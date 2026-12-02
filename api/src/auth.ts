import jwt from "jsonwebtoken";
import crypto from "crypto";
import Joi from "joi";
import { getDb } from "./mongo";

import { capture, captureMessage } from "./sentry";
import { config } from "./config";
import { logger } from "./logger";
import { sendTemplate } from "./brevo";
import {
  JWT_SIGNIN_MAX_AGE_SEC,
  JWT_TRUST_TOKEN_MONCOMPTE_MAX_AGE_SEC,
  JWT_TRUST_TOKEN_ADMIN_MAX_AGE_SEC,
  JWT_SESSION_ABSOLUTE_MAX_AGE_MS,
  JWT_SIGNIN_VERSION,
  JWT_TRUST_TOKEN_VERSION,
  JWT_TRUST_TOKEN_TYPE,
  checkJwtTrustTokenVersion,
} from "./jwt-options";
import { COOKIE_SIGNIN_MAX_AGE_MS, COOKIE_TRUST_TOKEN_ADMIN_JWT_MAX_AGE_MS, COOKIE_TRUST_TOKEN_MONCOMPTE_JWT_MAX_AGE_MS, setSessionCookie, clearSessionCookie } from "./cookie-options";
import { getToken } from "./passport";
import { validatePassword, ERRORS, isYoung, STEPS2023, isReferent, validateBirthDate, normalizeString } from "./utils";
import { revokeAccessAfterEmailChange, notifyPreviousEmailOfChange } from "./young/edition/youngEditionService";
import {
  SENDINBLUE_TEMPLATES,
  PHONE_ZONES_NAMES_ARR,
  isFeatureEnabled,
  FEATURES_NAME,
  YOUNG_SOURCE,
  YOUNG_SOURCE_LIST,
  departmentToAcademy,
  DURATION_BEFORE_EXPIRATION_2FA_MONCOMPTE_MS,
  DURATION_BEFORE_EXPIRATION_2FA_ADMIN_MS,
  YOUNG_STATUS,
  ROLE_JEUNE,
  ROLES,
  ReferentStatus,
  isDecommissionedRole,
  ERRORS as SNU_ERRORS,
  FeatureFlagName,
  getUserRoles,
} from "snu-lib";

import { serializeYoung, serializeReferent } from "./utils/serializer";
import { consumeLoginAttempt, resetLoginAttempts, consume2FAAttempt, consumeEmailValidationAttempt, isLoginLocked, compareAgainstDummyHash } from "./services/auth/attemptCounters";
import { validateFirstName } from "./utils/validator";
import { getFilteredSessions } from "./utils/cohort";

import { ClasseModel, EtablissementModel, CohortModel } from "./models";
import { getFeatureFlagsAvailable, isFeatureAvailable } from "./featureFlag/featureFlagService";
import { isReferentAccessAllowed } from "./featureFlag/adminAccessRestriction";
import { isYoungAccessClosed } from "./young/youngAccessClosure";
import { getAcl } from "./services/iam/Permission.service";

// Rôles invités à contacter la personne référente après la fermeture de leurs comptes.
const CLOSED_REFERENT_ROLES: string[] = [ROLES.REFERENT_REGION, ROLES.REFERENT_DEPARTMENT];
// Rôles de structure, dont les comptes sont fermés depuis le 30 novembre 2026 (fin du SNU).
const CLOSED_STRUCTURE_ROLES: string[] = [ROLES.RESPONSIBLE, ROLES.SUPERVISOR];

// Délai minimal entre deux envois du lien de réinitialisation imposée à un même compte.
const PASSWORD_RESET_RESEND_DELAY_MS = 5 * 60 * 1000;

// En deçà de cette validité restante, le lien en cours n'est plus renvoyé : un nouveau jeton part.
// Au-delà, renvoyer le même jeton garde valables les e-mails déjà reçus (voir sendPasswordResetLink).
export const PASSWORD_RESET_TOKEN_MIN_REMAINING_MS = 60 * 60 * 1000;

// Le trust token ("cet appareil a déjà passé le 2FA") est lié au compte qui l'a obtenu :
// sans cette liaison, le nom du cookie (`trust_token-<_id>`) est la seule chose qui porte
// l'identité, et il est choisi par le client — n'importe quel trust token valide (ou même
// un JWT de session, signé avec le même secret) rejouait alors le 2FA de n'importe qui.
function signTrustToken(user, maxAgeSec: number): string {
  return jwt.sign(
    {
      __v: JWT_TRUST_TOKEN_VERSION,
      type: JWT_TRUST_TOKEN_TYPE,
      _id: user._id.toString(),
      passwordChangedAt: user.passwordChangedAt ?? null,
    },
    config.JWT_SECRET,
    { expiresIn: maxAgeSec },
  );
}

function isTrustTokenValidForUser(trustToken: string, user): boolean {
  let jwtPayload;
  try {
    jwtPayload = jwt.verify(trustToken, config.JWT_SECRET);
  } catch (e) {
    return false;
  }

  const { error, value } = Joi.object({
    __v: Joi.string().required(),
    type: Joi.string().valid(JWT_TRUST_TOKEN_TYPE).required(),
    _id: Joi.string().required(),
    passwordChangedAt: Joi.date().allow(null).required(),
  }).validate(jwtPayload, { stripUnknown: true });

  if (error) return false;
  if (!checkJwtTrustTokenVersion(value)) return false;
  if (value._id !== user._id.toString()) return false;
  // Un changement de mot de passe révoque les appareils de confiance.
  if (user.passwordChangedAt?.getTime() !== value.passwordChangedAt?.getTime()) return false;

  return true;
}

class Auth {
  model: any;

  constructor(model) {
    this.model = model;
  }

  // Young signup (not refs)
  async signUp(req, res) {
    // Comptes volontaires fermés : plus aucune création de compte non plus.
    if (isYoungAccessClosed()) return res.status(403).send({ ok: false, code: SNU_ERRORS.YOUNG_ACCOUNT_CLOSED });
    const isCLE = req.body.source === YOUNG_SOURCE.CLE;
    if (isCLE) {
      await this.signupCLE(req, res);
    } else {
      await this.signupVolontaire(req, res);
    }
  }

  async countDocumentsInView(normalizedFirstName, normalizedLastName, birthdateAt) {
    const countResult = await getDb()
      .collection("normalizeName")
      .aggregate([
        {
          $match: {
            normalizedFirstName: normalizedFirstName,
            normalizedLastName: normalizedLastName,
            birthdateAt: birthdateAt,
          },
        },
        {
          $count: "count",
        },
      ])
      .toArray();
    return countResult.length > 0 ? countResult[0].count : 0;
  }

  async signupVolontaire(req, res) {
    try {
      const { error, value } = Joi.object({
        email: Joi.string().lowercase().trim().email().required(),
        phone: Joi.string().trim().required(),
        phoneZone: Joi.string()
          .trim()
          .valid(...PHONE_ZONES_NAMES_ARR)
          .required(),
        firstName: validateFirstName().trim().required(),
        lastName: Joi.string().uppercase().trim().required(),
        password: Joi.string().required(),
        birthdateAt: Joi.date().required(),
        frenchNationality: Joi.string().trim().required(),
        schooled: Joi.string().trim().required(),
        grade: Joi.string().trim().valid("NOT_SCOLARISE", "4eme", "3eme", "2ndePro", "2ndeGT", "1erePro", "1ereGT", "TermPro", "TermGT", "CAP", "1ereCAP", "2ndeCAP", "Autre"),
        schoolName: Joi.string().trim(),
        schoolType: Joi.string().trim(),
        schoolAddress: Joi.string().trim(),
        schoolZip: Joi.string().trim().allow(null, ""),
        schoolCity: Joi.string().trim(),
        schoolDepartment: Joi.string().trim(),
        schoolRegion: Joi.string().trim(),
        schoolCountry: Joi.string().trim(),
        schoolId: Joi.string().trim(),
        zip: Joi.string().trim(),
        cohort: Joi.string().trim().required(),
      }).validate(req.body);

      if (error) {
        if (error.details[0].path.find((e) => e === "email")) return res.status(400).send({ ok: false, user: null, code: ERRORS.EMAIL_INVALID });
        if (error.details[0].path.find((e) => e === "password")) return res.status(400).send({ ok: false, user: null, code: ERRORS.PASSWORD_NOT_VALIDATED });
        return res.status(400).send({ ok: false, code: ERRORS.INVALID_PARAMS });
      }

      const {
        email,
        phone,
        phoneZone,
        firstName,
        lastName,
        password,
        birthdateAt,
        frenchNationality,
        schooled,
        schoolName,
        schoolType,
        schoolAddress,
        schoolZip,
        schoolCity,
        schoolDepartment,
        schoolRegion,
        schoolCountry,
        schoolId,
        zip,
        cohort,
        grade,
      } = value;
      if (!validatePassword(password)) return res.status(400).send({ ok: false, user: null, code: ERRORS.PASSWORD_NOT_VALIDATED });

      const formatedDate = new Date(birthdateAt);
      formatedDate.setUTCHours(11, 0, 0);

      if (!validateBirthDate(formatedDate)) return res.status(400).send({ ok: false, user: null, code: ERRORS.INVALID_PARAMS });
      const normalizedFirstName = normalizeString(firstName);
      const normalizedLastName = normalizeString(lastName);

      const count = await this.countDocumentsInView(normalizedFirstName, normalizedLastName, formatedDate);
      if (count > 0) return res.status(409).send({ ok: false, code: ERRORS.USER_ALREADY_REGISTERED });
      let sessions = await getFilteredSessions(value, req.headers["x-user-timezone"] || null);
      if (config.ENVIRONMENT !== "production") sessions.push({ name: "à venir" } as any);
      const session = sessions.find(({ name }) => name === value.cohort);
      if (!session) return res.status(409).send({ ok: false, code: ERRORS.OPERATION_NOT_ALLOWED });

      const tokenEmailValidation = await crypto.randomInt(1000000);

      const isEmailValidationEnabled = isFeatureEnabled(FEATURES_NAME.EMAIL_VALIDATION, undefined, config.ENVIRONMENT);

      const cohortModel = await CohortModel.findOne({ name: cohort });

      const user = new this.model({
        email,
        phone,
        phoneZone,
        firstName,
        lastName,
        password,
        birthdateAt: formatedDate,
        frenchNationality,
        schooled,
        schoolName,
        schoolType,
        schoolAddress,
        schoolZip,
        schoolCity,
        schoolDepartment,
        schoolRegion,
        schoolCountry,
        schoolId,
        zip,
        cohort,
        cohortId: cohortModel?._id,
        grade,
        inscriptionStep2023: isEmailValidationEnabled ? STEPS2023.EMAIL_WAITING_VALIDATION : STEPS2023.COORDONNEES,
        emailVerified: "false",
        tokenEmailValidation,
        attemptsEmailValidation: 0,
        tokenEmailValidationExpires: Date.now() + 1000 * 60 * 60,
      });

      await user.save({
        fromUser: {
          _id: user._id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
        },
      });
      if (isEmailValidationEnabled) {
        await sendTemplate(SENDINBLUE_TEMPLATES.SIGNUP_EMAIL_VALIDATION, {
          emailTo: [{ name: `${user.firstName} ${user.lastName}`, email }],
          params: {
            registration_code: tokenEmailValidation,
            cta: `${config.APP_URL}/preinscription/email-validation?token=${tokenEmailValidation}`,
          },
        });
      } else {
        await sendTemplate(SENDINBLUE_TEMPLATES.young.INSCRIPTION_STARTED, {
          emailTo: [{ name: `${user.firstName} ${user.lastName}`, email: user.email }],
          params: {
            firstName: user.firstName,
            lastName: user.lastName,
            cta: `${config.APP_URL}/inscription2023?utm_campaign=transactionnel+compte+créé&utm_source=notifauto&utm_medium=mail+219+accéder`,
          },
        });
      }

      const token = jwt.sign({ __v: JWT_SIGNIN_VERSION, _id: user.id, lastLogoutAt: null, passwordChangedAt: null, emailVerified: "false" }, config.JWT_SECRET, {
        expiresIn: JWT_SIGNIN_MAX_AGE_SEC,
      });
      setSessionCookie(res, "jwt_young", token, COOKIE_SIGNIN_MAX_AGE_MS);

      return res.status(200).send({
        ok: true,
        user: serializeYoung(user, user),
      });
    } catch (error) {
      if (error.code === 11000) return res.status(409).send({ ok: false, code: ERRORS.USER_ALREADY_REGISTERED });
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async signupCLE(req, res) {
    try {
      let schema = {
        email: Joi.string().lowercase().trim().email().required(),
        phone: Joi.string().trim().required(),
        phoneZone: Joi.string()
          .trim()
          .valid(...PHONE_ZONES_NAMES_ARR)
          .required(),
        firstName: validateFirstName().trim().required(),
        lastName: Joi.string().uppercase().trim().required(),
        password: Joi.string().required(),
        birthdateAt: Joi.date().required(),
        grade: Joi.string().trim().valid("4eme", "3eme", "2ndePro", "2ndeGT", "1erePro", "1ereGT", "TermPro", "TermGT", "CAP", "Autre", "1ereCAP", "2ndeCAP"),
        frenchNationality: Joi.string().trim().required(),
        source: Joi.string()
          .trim()
          .valid(...YOUNG_SOURCE_LIST)
          .allow(null, ""),
        classeId: Joi.string().trim().required(),
      };

      const { error, value } = Joi.object(schema).validate(req.body);

      if (error) {
        if (error.details[0].path.find((e) => e === "email")) return res.status(400).send({ ok: false, user: null, code: ERRORS.EMAIL_INVALID });
        if (error.details[0].path.find((e) => e === "password")) return res.status(400).send({ ok: false, user: null, code: ERRORS.PASSWORD_NOT_VALIDATED });
        return res.status(400).send({ ok: false, code: ERRORS.INVALID_PARAMS });
      }

      const { email, phone, phoneZone, firstName, lastName, password, grade, birthdateAt, frenchNationality, classeId } = value;

      if (!validatePassword(password)) return res.status(400).send({ ok: false, user: null, code: ERRORS.PASSWORD_NOT_VALIDATED });

      const formatedDate = new Date(birthdateAt);
      formatedDate.setUTCHours(11, 0, 0);
      const normalizedFirstName = normalizeString(firstName);
      const normalizedLastName = normalizeString(lastName);

      const count = await this.countDocumentsInView(normalizedFirstName, normalizedLastName, formatedDate);
      if (count > 0) return res.status(409).send({ ok: false, code: ERRORS.USER_ALREADY_REGISTERED });

      const classe = await ClasseModel.findOne({ _id: classeId });
      if (!classe) {
        return res.status(400).send({ ok: false, code: ERRORS.NOT_FOUND });
      }

      const countOfUsersInClass = await this.model.countDocuments({
        classeId,
        deletedAt: { $exists: false },
        status: YOUNG_STATUS.VALIDATED,
      });
      logger.info(`Auth / signup - youngs : ${countOfUsersInClass} in class ${classeId}`);
      if (countOfUsersInClass >= classe.totalSeats) {
        return res.status(409).send({ ok: false, code: ERRORS.OPERATION_NOT_ALLOWED });
      }

      const etablissement = await EtablissementModel.findById(classe.etablissementId);
      if (!etablissement) {
        return res.status(400).send({ ok: false, code: ERRORS.NOT_FOUND });
      }

      const tokenEmailValidation = await crypto.randomInt(1000000);

      const isEmailValidationEnabled = isFeatureEnabled(FEATURES_NAME.EMAIL_VALIDATION, undefined, config.ENVIRONMENT);

      const cohort = await CohortModel.findById(classe.cohortId);

      const userData = {
        email,
        phone,
        phoneZone,
        firstName,
        lastName,
        password,
        grade,
        birthdateAt: formatedDate,
        frenchNationality,
        inscriptionStep2023: isEmailValidationEnabled ? STEPS2023.EMAIL_WAITING_VALIDATION : STEPS2023.COORDONNEES,
        emailVerified: "false",
        tokenEmailValidation,
        attemptsEmailValidation: 0,
        tokenEmailValidationExpires: Date.now() + 1000 * 60 * 60,
        source: YOUNG_SOURCE.CLE,
        schooled: "true",
        schoolName: etablissement.name,
        schoolType: etablissement.type[0],
        schoolAddress: etablissement.address,
        schoolZip: etablissement.zip,
        schoolCity: etablissement.city,
        schoolDepartment: etablissement.department,
        schoolRegion: etablissement.region,
        schoolCountry: etablissement.country,
        schoolId: etablissement.schoolId,
        zip: etablissement.zip,
        academy: departmentToAcademy[etablissement.department],
        classeId: classe._id,
        etablissementId: etablissement._id,
        cohort: classe.cohort,
        cohesionCenterId: classe.cohesionCenterId,
        sessionPhase1Id: classe.sessionId,
        meetingPointId: classe.pointDeRassemblementId,
        cohortId: cohort?._id,
      };

      const user = new this.model(userData);
      await user.save({
        fromUser: {
          _id: user._id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
        },
      });
      if (!user) {
        throw new Error("Error while creating user");
      }

      if (isEmailValidationEnabled) {
        await sendTemplate(SENDINBLUE_TEMPLATES.SIGNUP_EMAIL_VALIDATION, {
          emailTo: [{ name: `${user.firstName} ${user.lastName}`, email }],
          params: {
            registration_code: tokenEmailValidation,
            cta: `${config.APP_URL}/preinscription/email-validation?token=${tokenEmailValidation}`,
          },
        });
      } else {
        await sendTemplate(SENDINBLUE_TEMPLATES.young.INSCRIPTION_STARTED, {
          emailTo: [{ name: `${user.firstName} ${user.lastName}`, email: user.email }],
          params: {
            firstName: user.firstName,
            lastName: user.lastName,
            cta: `${config.APP_URL}/inscription2023?utm_campaign=transactionnel+compte+créé&utm_source=notifauto&utm_medium=mail+219+accéder`,
          },
        });
      }

      const token = jwt.sign({ __v: JWT_SIGNIN_VERSION, _id: user.id, lastLogoutAt: null, passwordChangedAt: null, emailVerified: "false" }, config.JWT_SECRET, {
        expiresIn: JWT_SIGNIN_MAX_AGE_SEC,
      });
      setSessionCookie(res, "jwt_young", token, COOKIE_SIGNIN_MAX_AGE_MS);
      return res.status(200).send({
        ok: true,
        user: serializeYoung(user, user),
      });
    } catch (error) {
      if (error.code === 11000) return res.status(409).send({ ok: false, code: ERRORS.USER_ALREADY_REGISTERED });
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async signin(req, res) {
    const { error, value } = Joi.object({ email: Joi.string().lowercase().trim().email().required(), password: Joi.string().required() }).unknown().validate(req.body);
    if (error) return res.status(400).send({ ok: false, code: ERRORS.EMAIL_AND_PASSWORD_REQUIRED });

    const { password, email } = value;
    try {
      const now = new Date();
      const user = await this.model.findOne({ email, deletedAt: { $exists: false } });
      const exists = Boolean(user) && user.status !== "DELETED";

      // PM5 (25/09/2026, résiduel de M4) : un email inconnu doit être indiscernable, en code comme
      // en temps de réponse, d'un mot de passe faux sur un compte verrouillé. Un hash bcrypt factice
      // de même coût (10) est comparé pour occuper un temps équivalent à `user.comparePassword`.
      if (!exists) {
        await compareAgainstDummyHash(password);
        return res.status(401).send({ ok: false, code: ERRORS.EMAIL_OR_PASSWORD_INVALID });
      }

      // La tentative est consommée AVANT bcrypt, et le verrou est décidé par cette même opération
      // atomique : N requêtes concurrentes ne franchissent pas toutes le plafond pendant le hachage (M4),
      // et un verrou posé par une requête sœur après la lecture du compte refuse les suivantes. Un
      // compte verrouillé ne consomme rien et son verrou n'est pas prolongé.
      const attempt = await consumeLoginAttempt(this.model, user._id, now);
      if (attempt.blocked) {
        // Refus décidé sans consulter le mot de passe soumis : la réponse est celle d'un mot de passe
        // faux ou d'un email inconnu (PM5), elle ne dépend ni de l'exactitude du mot de passe ni de
        // l'état du verrou. Une comparaison bcrypt factice occupe le temps d'une vraie.
        await compareAgainstDummyHash(password);
        return res.status(401).send({ ok: false, code: ERRORS.EMAIL_OR_PASSWORD_INVALID });
      }

      // Un délai posé par cette tentative vaut pour la SUIVANTE : celle-ci reste évaluée.
      const match = await user.comparePassword(password);
      if (!match) return res.status(401).send({ ok: false, code: ERRORS.EMAIL_OR_PASSWORD_INVALID });

      // Mot de passe bon : le compteur est purgé tout de suite, y compris quand
      // le parcours se poursuit en 2FA, pour qu'un utilisateur qui relance
      // plusieurs fois sa connexion ne se verrouille pas lui-même.
      await resetLoginAttempts(this.model, user._id);
      user.set({ loginAttempts: 0, nextLoginAttemptIn: null });

      if (user?.status === ReferentStatus.INACTIVE) {
        // Fermeture des comptes de référents : un référent régional ou départemental reçoit un code
        // dédié, que l'écran de connexion traduit en invitation à contacter la personne référente.
        // Derrière un feature flag, pour ne l'afficher qu'à partir de la fermeture.
        const isClosedReferent = isReferent(user) && getUserRoles(user).some((role) => CLOSED_REFERENT_ROLES.includes(role));
        if (isClosedReferent && (await isFeatureAvailable(FeatureFlagName.REFERENT_CLOSURE_CONTACT_MESSAGE))) {
          return res.status(401).send({ ok: false, code: SNU_ERRORS.REFERENT_ACCOUNT_CLOSED });
        }
        // Fermeture des comptes de structure (SNU-169) : un responsable ou superviseur de structure
        // désactivé reçoit un code dédié, que l'écran de connexion traduit en message de fin du SNU.
        const isClosedStructure = isReferent(user) && getUserRoles(user).some((role) => CLOSED_STRUCTURE_ROLES.includes(role));
        if (isClosedStructure) {
          return res.status(401).send({ ok: false, code: SNU_ERRORS.STRUCTURE_ACCOUNT_CLOSED });
        }
        return res.status(401).send({ ok: false, code: SNU_ERRORS.REFERENT_INACTIVE });
      }

      // Comptes volontaires fermés : refusé après le contrôle du mot de passe, comme un compte
      // référent désactivé, pour ne rien révéler à qui ne connaît pas le mot de passe.
      if (isYoung(user) && isYoungAccessClosed()) {
        return res.status(401).send({ ok: false, code: SNU_ERRORS.YOUNG_ACCOUNT_CLOSED });
      }

      // Rôle décommissionné (GOO-56, P24) : plus aucune session, quel que soit le statut du compte.
      // Absorbe l'ancien verrou CLE (H17), qui ne visait qu'ADMINISTRATEUR_CLE/REFERENT_CLASSE et
      // renvoyait en clair l'invitationToken par la branche VERIFICATION_REQUIRED, supprimée ici.
      if (isReferent(user) && isDecommissionedRole(user)) {
        return res.status(401).send({ ok: false, code: SNU_ERRORS.REFERENT_INACTIVE });
      }

      // Verrouillage temporaire de l'accès référent : refusé avant l'envoi du code 2FA.
      if (isReferent(user) && !(await isReferentAccessAllowed(user._id.toString()))) {
        return res.status(401).send({ ok: false, code: SNU_ERRORS.ADMIN_ACCESS_RESTRICTED });
      }

      // Empreinte du mot de passe exposée (index ES, #5310) : le mot de passe, même juste, n'ouvre
      // plus de session. Le lien de réinitialisation part vers l'adresse du compte ; ce code n'est
      // renvoyé qu'après un mot de passe juste, il ne renseigne donc pas sur l'existence du compte.
      if (user.passwordResetRequired) {
        await this.sendRequiredPasswordReset(user);
        return res.status(401).send({ ok: false, code: SNU_ERRORS.PASSWORD_RESET_REQUIRED });
      }

      const shouldUse2FA = async () => {
        try {
          if (!config.ENABLE_2FA) return false;

          const trustToken = req.cookies[`trust_token-${user._id}`];
          if (!trustToken) return true;

          return !isTrustTokenValidForUser(trustToken, user);
        } catch (e) {
          capture(e);
          return true; // Handle JWT verification errors or other exceptions
        }
      };

      if (await shouldUse2FA()) {
        const token2FA = await crypto.randomInt(1000000);
        if (config.ENVIRONMENT === "development") {
          logger.debug(`2FA code : ${token2FA}`);
        }

        if (isYoung(user)) user.set({ token2FA, attempts2FA: 0, token2FAExpires: Date.now() + DURATION_BEFORE_EXPIRATION_2FA_MONCOMPTE_MS });
        else if (isReferent(user)) user.set({ token2FA, attempts2FA: 0, token2FAExpires: Date.now() + DURATION_BEFORE_EXPIRATION_2FA_ADMIN_MS });
        await user.save();

        await sendTemplate(SENDINBLUE_TEMPLATES.SIGNIN_2FA, {
          emailTo: [{ name: `${user.firstName} ${user.lastName}`, email }],
          params: {
            token2FA,
            duration: isYoung(user) ? `${DURATION_BEFORE_EXPIRATION_2FA_MONCOMPTE_MS / 60 / 1000} minutes` : `${DURATION_BEFORE_EXPIRATION_2FA_ADMIN_MS / 60 / 1000} minutes`,
            cta: isYoung(user) ? `${config.APP_URL}/auth/2fa?email=${encodeURIComponent(user.email)}` : `${config.ADMIN_URL}/auth/2fa?email=${encodeURIComponent(user.email)}`,
          },
        });

        return res.status(200).send({
          ok: true,
          code: "2FA_REQUIRED",
        });
      }

      user.set({ lastLoginAt: Date.now(), lastActivityAt: Date.now() });
      await user.save();

      const token = jwt.sign({ __v: JWT_SIGNIN_VERSION, _id: user.id, lastLogoutAt: user.lastLogoutAt, passwordChangedAt: user.passwordChangedAt }, config.JWT_SECRET, {
        expiresIn: JWT_SIGNIN_MAX_AGE_SEC,
      });
      if (isYoung(user)) setSessionCookie(res, "jwt_young", token, COOKIE_SIGNIN_MAX_AGE_MS);
      else if (isReferent(user)) setSessionCookie(res, "jwt_ref", token, COOKIE_SIGNIN_MAX_AGE_MS);

      const data = isYoung(user) ? serializeYoung(user, user) : serializeReferent(user);
      data.featureFlags = await getFeatureFlagsAvailable();
      if (isYoung(user)) {
        data.acl = await getAcl({ ...user, roles: [ROLE_JEUNE] });
      } else if (isReferent(user)) {
        data.acl = await getAcl(user);
      }

      return res.status(200).send({
        ok: true,
        user: data,
        data,
      });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async signin2FA(req, res) {
    try {
      const { error, value } = Joi.object({
        email: Joi.string().lowercase().trim().email().required(),
        token_2fa: Joi.string().required(),
        rememberMe: Joi.boolean().required(),
      })
        .unknown()
        .validate(req.body);
      if (error) return res.status(400).send({ ok: false, code: ERRORS.INVALID_BODY });
      const { email, token_2fa, rememberMe } = value;
      // L'essai est consommé dans la même opération que le contrôle de plafond :
      // au-delà de 3, plus aucune requête ne matche, même en concurrence (M5).
      const user = await consume2FAAttempt(this.model, email);

      if (!user) return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_TOKEN_EXPIRED_OR_INVALID });
      if (user.status === "DELETED" || (user as any).anonymized) return res.status(401).send({ ok: false, code: ERRORS.EMAIL_OR_PASSWORD_INVALID });
      // Comptes volontaires fermés : le code 2FA a pu être émis avant la fermeture.
      if (isYoung(user) && isYoungAccessClosed()) {
        return res.status(401).send({ ok: false, code: SNU_ERRORS.YOUNG_ACCOUNT_CLOSED });
      }
      // Rôle décommissionné (GOO-56, P24) : le code 2FA a pu être émis avant la décommission.
      if (isReferent(user) && isDecommissionedRole(user)) {
        return res.status(401).send({ ok: false, code: SNU_ERRORS.REFERENT_INACTIVE });
      }
      if (user.token2FA !== token_2fa) {
        return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_TOKEN_EXPIRED_OR_INVALID });
      }
      // Verrouillage temporaire : le code 2FA a pu être émis avant son activation.
      if (isReferent(user) && !(await isReferentAccessAllowed(user._id.toString()))) {
        return res.status(401).send({ ok: false, code: SNU_ERRORS.ADMIN_ACCESS_RESTRICTED });
      }
      // Le code 2FA a pu être émis avant que la réinitialisation ne soit imposée.
      if (user.passwordResetRequired) {
        user.set({ token2FA: null, token2FAExpires: null });
        await this.sendRequiredPasswordReset(user);
        return res.status(401).send({ ok: false, code: SNU_ERRORS.PASSWORD_RESET_REQUIRED });
      }

      user.set({ token2FA: null, token2FAExpires: null });
      user.set({ loginAttempts: 0, attempts2FA: 0 });
      user.set({ lastLoginAt: Date.now(), lastActivityAt: Date.now() });
      if (!user.emailVerified || user.emailVerified === "false") {
        user.set({ emailVerified: "true" });
        if (user.inscriptionStep2023 === STEPS2023.EMAIL_WAITING_VALIDATION) {
          user.set({ inscriptionStep2023: STEPS2023.COORDONNEES });
        }
      }
      await user.save();

      const token = jwt.sign({ __v: JWT_SIGNIN_VERSION, _id: user.id, lastLogoutAt: user.lastLogoutAt, passwordChangedAt: user.passwordChangedAt }, config.JWT_SECRET, {
        expiresIn: JWT_SIGNIN_MAX_AGE_SEC,
      });
      if (isYoung(user)) {
        if (rememberMe) {
          const trustToken = signTrustToken(user, JWT_TRUST_TOKEN_MONCOMPTE_MAX_AGE_SEC);
          setSessionCookie(res, `trust_token-${user._id}`, trustToken, COOKIE_TRUST_TOKEN_MONCOMPTE_JWT_MAX_AGE_MS);
        }
        setSessionCookie(res, "jwt_young", token, COOKIE_SIGNIN_MAX_AGE_MS);
      } else if (isReferent(user)) {
        if (rememberMe) {
          const trustToken = signTrustToken(user, JWT_TRUST_TOKEN_ADMIN_MAX_AGE_SEC);
          setSessionCookie(res, `trust_token-${user._id}`, trustToken, COOKIE_TRUST_TOKEN_ADMIN_JWT_MAX_AGE_MS);
        }
        setSessionCookie(res, "jwt_ref", token, COOKIE_SIGNIN_MAX_AGE_MS);
      }

      const data = isYoung(user) ? serializeYoung(user, user) : serializeReferent(user);
      data.featureFlags = await getFeatureFlagsAvailable();
      return res.status(200).send({
        ok: true,
        user: data,
        data,
      });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async requestEmailUpdate(req, res) {
    try {
      const { error, value } = Joi.object({ email: Joi.string().lowercase().trim().email().required(), password: Joi.string().required() }).unknown().validate(req.body);
      if (error) {
        capture(error);
        return res.status(400).send({ ok: false, code: ERRORS.INVALID_PARAMS });
      }

      const { password, email } = value;

      if (req.user.email === email) return res.status(400).send({ ok: false, code: ERRORS.EMAIL_UNCHANGED });

      // Le mot de passe est vérifié AVANT toute recherche sur l'email visé :
      // sinon la route sert d'oracle d'existence de compte à tout jeune
      // authentifié, sans qu'il ait à connaître son propre mot de passe (M6).
      // Même verrou que `resetPassword` : l'essai est consommé atomiquement avant la comparaison.
      const now = new Date();
      const lockedUser = await this.model.findById(req.user._id);
      if (!lockedUser) return res.status(400).send({ ok: false, code: ERRORS.BAD_REQUEST });
      if (isLoginLocked(lockedUser, now)) return res.status(400).send({ ok: false, code: "TOO_MANY_REQUESTS", data: { nextLoginAttemptIn: lockedUser.nextLoginAttemptIn } });

      const attempt = await consumeLoginAttempt(this.model, lockedUser._id, now);
      if (attempt.blocked) {
        return res.status(400).send({ ok: false, code: "TOO_MANY_REQUESTS", data: { nextLoginAttemptIn: attempt.nextLoginAttemptIn } });
      }

      const match = await req.user.comparePassword(password);
      if (!match) {
        if (attempt.delayed) return res.status(400).send({ ok: false, code: "TOO_MANY_REQUESTS", data: { nextLoginAttemptIn: attempt.nextLoginAttemptIn } });
        return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_INVALID });
      }
      await resetLoginAttempts(this.model, lockedUser._id);

      // is new email already used?
      const existingUser = await this.model.findOne({
        email,
      });
      if (existingUser) return res.status(409).send({ ok: false, code: ERRORS.EMAIL_ALREADY_USED });

      const currentUser = await this.model.findOne({
        email: req.user.email,
      });

      if (!currentUser) return res.status(400).send({ ok: false, code: ERRORS.BAD_REQUEST });
      const tokenEmailValidation = await crypto.randomInt(1000000);
      // GOO-200 : une demande en libre-service (mot de passe déjà vérifié ci-dessus) écrase un
      // signalement "demande initiée par un référent" resté en attente — sinon la validation
      // qui suit révoquerait les accès et avertirait l'ancienne adresse comme si le volontaire
      // n'avait pas lui-même choisi la nouvelle, ce qui n'est pas le comportement du libre-service.
      currentUser.set({
        newEmail: value.email,
        tokenEmailValidation,
        attemptsEmailValidation: 0,
        tokenEmailValidationExpires: Date.now() + 1000 * 60 * 60,
        newEmailRequestedByReferent: false,
      });

      await currentUser.save();

      await sendTemplate(SENDINBLUE_TEMPLATES.PROFILE_EMAIL_VALIDATION, {
        emailTo: [{ name: `${currentUser.firstName} ${currentUser.lastName}`, email: value.email }],
        params: {
          registration_code: tokenEmailValidation,
          cta: `${config.APP_URL}/account/general?newEmailValidationToken=${tokenEmailValidation}`,
        },
      });

      return res.status(200).send({ ok: true });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async validateEmailUpdate(req, res) {
    try {
      // GOO-200 : une session empruntée par un référent (POST /referent/signin_as/young/:id)
      // ne doit pas pouvoir valider elle-même le code envoyé au volontaire — la confirmation
      // doit venir du volontaire, pas de celui qui a demandé le changement.
      if (req.user.impersonateId) return res.status(403).send({ ok: false, code: ERRORS.OPERATION_UNAUTHORIZED });
      const { error, value } = Joi.object({ token_email_validation: Joi.string().required() }).unknown().validate(req.body);
      if (error) return res.status(400).send({ ok: false, code: ERRORS.INVALID_BODY });
      const { token_email_validation } = value;
      const user = await consumeEmailValidationAttempt(this.model, { email: req.user.email });

      if (!user) return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_TOKEN_EXPIRED_OR_INVALID });
      if (!user.newEmail) return res.status(400).send({ ok: false, code: ERRORS.BAD_REQUEST });
      if (user.tokenEmailValidation !== token_email_validation) {
        return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_TOKEN_EXPIRED_OR_INVALID });
      }

      const existingUser = await this.model.findOne({
        email: user.newEmail,
      });

      if (existingUser) return res.status(409).send({ ok: false, code: ERRORS.EMAIL_ALREADY_USED });

      // GOO-200 : si la demande vient d'un référent (PUT /young-edition/:id/identite), la bascule
      // d'adresse doit couper les accès en cours et avertir l'ancienne adresse — contrairement au
      // libre-service, qui a déjà prouvé l'identité par mot de passe (api/src/auth.ts requestEmailUpdate).
      const wasRequestedByReferent = !!user.newEmailRequestedByReferent;
      const previousEmail = user.email;

      user.set({ tokenEmailValidation: null, tokenEmailValidationExpires: null, attemptsEmailValidation: 0, email: user.newEmail, newEmail: null, newEmailRequestedByReferent: false });
      if (wasRequestedByReferent) revokeAccessAfterEmailChange(user);
      await user.save();
      if (wasRequestedByReferent) await notifyPreviousEmailOfChange(user, previousEmail);

      const data = isYoung(user) ? serializeYoung(user, user) : serializeReferent(user);
      data.featureFlags = await getFeatureFlagsAvailable();

      return res.status(200).send({
        ok: true,
        user: data,
      });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async validateEmail(req, res) {
    try {
      const { error, value } = Joi.object({ token_email_validation: Joi.string().required() }).unknown().validate(req.body);
      if (error) return res.status(400).send({ ok: false, code: ERRORS.INVALID_BODY });
      const { token_email_validation } = value;
      const user = await consumeEmailValidationAttempt(this.model, { email: req.user.email, emailVerified: "false" });
      if (!user) return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_TOKEN_EXPIRED_OR_INVALID });
      if (user.tokenEmailValidation !== token_email_validation) {
        return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_TOKEN_EXPIRED_OR_INVALID });
      }

      user.set({ tokenEmailValidation: null, tokenEmailValidationExpires: null, attemptsEmailValidation: 0, emailVerified: "true" });
      if (user.inscriptionStep2023 === STEPS2023.EMAIL_WAITING_VALIDATION) {
        user.set({ inscriptionStep2023: STEPS2023.COORDONNEES });
      }
      await user.save();

      // Plus d'e-mail « inscription commencée » : il renvoyait vers le tunnel d'inscription, supprimé (lot H1).

      const token = jwt.sign({ __v: JWT_SIGNIN_VERSION, _id: user.id, lastLogoutAt: user.lastLogoutAt, passwordChangedAt: user.passwordChangedAt }, config.JWT_SECRET, {
        expiresIn: JWT_SIGNIN_MAX_AGE_SEC,
      });
      if (isYoung(user)) {
        const trustToken = signTrustToken(user, JWT_TRUST_TOKEN_MONCOMPTE_MAX_AGE_SEC);
        setSessionCookie(res, `trust_token-${user._id}`, trustToken, COOKIE_TRUST_TOKEN_MONCOMPTE_JWT_MAX_AGE_MS);
        setSessionCookie(res, "jwt_young", token, COOKIE_SIGNIN_MAX_AGE_MS);
      } else if (isReferent(user)) {
        const trustToken = signTrustToken(user, JWT_TRUST_TOKEN_ADMIN_MAX_AGE_SEC);
        setSessionCookie(res, `trust_token-${user._id}`, trustToken, COOKIE_TRUST_TOKEN_ADMIN_JWT_MAX_AGE_MS);
        setSessionCookie(res, "jwt_ref", token, COOKIE_SIGNIN_MAX_AGE_MS);
      }

      const data = isYoung(user) ? serializeYoung(user, user) : serializeReferent(user);
      data.featureFlags = await getFeatureFlagsAvailable();
      return res.status(200).send({
        ok: true,
        user: data,
        data,
      });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async requestNewEmailValidationToken(req, res) {
    try {
      // GOO-200 : même restriction que validateEmailUpdate (une session empruntée ne doit pas
      // pouvoir redemander le code à la place du volontaire).
      if (req.user.impersonateId) return res.status(403).send({ ok: false, code: ERRORS.OPERATION_UNAUTHORIZED });
      const user = await this.model.findOne({
        email: req.user.email,
      });
      if (!user) return res.status(400).send({ ok: false, code: ERRORS.BAD_REQUEST });

      if (!(user.emailVerified === "false" || user.newEmail)) {
        return res.status(400).send({ ok: false, code: ERRORS.BAD_REQUEST });
      }

      const tokenEmailValidation = await crypto.randomInt(1000000);

      user.set({ tokenEmailValidation, attemptsEmailValidation: 0, tokenEmailValidationExpires: Date.now() + 1000 * 60 * 60 });
      await user.save();

      await sendTemplate(user.newEmail ? SENDINBLUE_TEMPLATES.PROFILE_EMAIL_VALIDATION : SENDINBLUE_TEMPLATES.SIGNUP_EMAIL_VALIDATION, {
        emailTo: [{ name: `${user.firstName} ${user.lastName}`, email: user.newEmail || user.email }],
        params: {
          registration_code: tokenEmailValidation,
          cta: user.newEmail
            ? `${config.APP_URL}/account/general?newEmailValidationToken=${tokenEmailValidation}`
            : `${config.APP_URL}/preinscription/email-validation?token=${tokenEmailValidation}`,
        },
      });

      return res.status(200).send({
        ok: true,
      });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async logout(req, res) {
    try {
      // Find user by token
      const { user } = req;
      user.set({ lastLogoutAt: Date.now() });
      await user.save();
      if (isYoung(user)) clearSessionCookie(res, "jwt_young");
      else if (isReferent(user)) clearSessionCookie(res, "jwt_ref");

      return res.status(200).send({ ok: true });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async signinToken(req, res) {
    const { error, value } = Joi.object({ token_ref: Joi.string(), token_young: Joi.string() }).validate({ token_ref: req.cookies.jwt_ref, token_young: req.cookies.jwt_young });
    if (error) return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });

    try {
      const { user } = req;
      user.set({ lastActivityAt: Date.now() });
      await user.save();
      const data = isYoung(user) ? serializeYoung(user, user) : serializeReferent(user);
      data.featureFlags = await getFeatureFlagsAvailable();
      const token = isYoung(user) ? value.token_young : value.token_ref;
      const jwtPayload = (await jwt.verify(token, config.JWT_SECRET)) as jwt.JwtPayload;
      if (jwtPayload._impersonateId) {
        data.impersonateId = jwtPayload._impersonateId;
      }
      if (!data || !token) {
        captureMessage("PB with signin_token", { extra: { data: data, token: token } });
        return res.status(401).send({ ok: false, code: ERRORS.PASSWORD_TOKEN_EXPIRED_OR_INVALID });
      }
      if (user?.status === ReferentStatus.INACTIVE) {
        return res.status(401).send({ ok: false, code: SNU_ERRORS.REFERENT_INACTIVE });
      }
      if (isYoung(user)) {
        data.acl = await getAcl({ ...user, roles: [ROLE_JEUNE] });
      } else if (isReferent(user)) {
        data.acl = await getAcl(user);
      }
      res.send({ ok: true, user: data, data });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async refreshToken(req, res) {
    const { error, value } = Joi.object({ token_ref: Joi.string(), token_young: Joi.string() }).validate({ token_ref: req.cookies.jwt_ref, token_young: req.cookies.jwt_young });
    if (error) return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    try {
      const { user } = req;
      if (user?.status === ReferentStatus.INACTIVE) {
        return res.status(401).send({ ok: false, code: SNU_ERRORS.REFERENT_INACTIVE });
      }
      // Durée absolue de session (GOO-16) : l'instant de connexion suit le jeton d'un renouvellement
      // à l'autre, et un jeton émis sans ce marqueur est daté par son `iat`. Passé le plafond, plus
      // de renouvellement : un jeton volé ne se prolonge plus indéfiniment.
      const currentPayload = jwt.decode(getToken(req) || "") as jwt.JwtPayload | null;
      const sessionStartedAt = typeof currentPayload?.sessionStartedAt === "number" ? currentPayload.sessionStartedAt : (currentPayload?.iat || 0) * 1000;
      if (!sessionStartedAt || Date.now() - sessionStartedAt > JWT_SESSION_ABSOLUTE_MAX_AGE_MS) {
        clearSessionCookie(res, "jwt_ref");
        return res.status(401).send({ ok: false, code: ERRORS.PASSWORD_TOKEN_EXPIRED_OR_INVALID });
      }

      user.set({ lastActivityAt: Date.now() });
      await user.save();
      const data = isYoung(user) ? serializeYoung(user, user) : serializeReferent(user);

      data.featureFlags = await getFeatureFlagsAvailable();
      data.impersonateId = req.user.impersonateId;

      const token = jwt.sign(
        {
          __v: JWT_SIGNIN_VERSION,
          _id: user.id,
          _impersonateId: req.user.impersonateId,
          lastLogoutAt: user.lastLogoutAt,
          passwordChangedAt: user.passwordChangedAt,
          sessionStartedAt,
        },
        config.JWT_SECRET,
        {
          expiresIn: JWT_SIGNIN_MAX_AGE_SEC,
        },
      );

      if (!data || !token) {
        captureMessage("PB with signin_token", { extra: { data, token } });
        return res.status(401).send({ ok: false, code: ERRORS.PASSWORD_TOKEN_EXPIRED_OR_INVALID });
      }

      setSessionCookie(res, "jwt_ref", token, COOKIE_SIGNIN_MAX_AGE_MS);
      res.send({ ok: true, user: data, data });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async checkPassword(req, res) {
    const { error, value } = Joi.object({
      password: Joi.string().required(),
    })
      .unknown()
      .validate(req.body);

    if (error) return res.status(400).send({ ok: false, code: ERRORS.INVALID_BODY });

    const { password } = value;

    try {
      const now = new Date();
      const user = await this.model.findById(req.user._id);

      // Même défaut que signin : le compteur doit être consommé atomiquement,
      // et avant la comparaison bcrypt.
      if (isLoginLocked(user, now)) return res.status(400).send({ ok: false, code: "TOO_MANY_REQUESTS", data: { nextLoginAttemptIn: user.nextLoginAttemptIn } });

      const attempt = await consumeLoginAttempt(this.model, user._id, now);
      if (attempt.blocked) {
        return res.status(400).send({ ok: false, code: "TOO_MANY_REQUESTS", data: { nextLoginAttemptIn: attempt.nextLoginAttemptIn } });
      }

      const match = await req.user.comparePassword(password);
      if (!match) {
        if (attempt.delayed) return res.status(400).send({ ok: false, code: "TOO_MANY_REQUESTS", data: { nextLoginAttemptIn: attempt.nextLoginAttemptIn } });
        return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_INVALID });
      }
      await resetLoginAttempts(this.model, user._id);

      return res.status(200).send({ ok: true });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async resetPassword(req, res) {
    const { error, value } = Joi.object({
      password: Joi.string().required(),
      newPassword: Joi.string().required(),
      verifyPassword: Joi.string().required(),
    })
      .unknown()
      .validate(req.body);

    if (error) return res.status(400).send({ ok: false, code: ERRORS.INVALID_BODY });

    const { password, verifyPassword, newPassword } = value;

    if (!validatePassword(newPassword)) {
      return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_NOT_VALIDATED });
    }

    try {
      const now = new Date();
      const user = await this.model.findById(req.user._id);

      // PM6 (25/09/2026, résiduel de M4) : même verrou que `checkPassword` — sans lui, une session
      // volée ou une XSS peut soumettre le mot de passe courant sans aucune limite de tentatives.
      if (isLoginLocked(user, now)) return res.status(401).send({ ok: false, code: "TOO_MANY_REQUESTS", data: { nextLoginAttemptIn: user.nextLoginAttemptIn } });

      const attempt = await consumeLoginAttempt(this.model, user._id, now);
      if (attempt.blocked) {
        return res.status(401).send({ ok: false, code: "TOO_MANY_REQUESTS", data: { nextLoginAttemptIn: attempt.nextLoginAttemptIn } });
      }

      const match = await req.user.comparePassword(password);
      if (!match) {
        if (attempt.delayed) return res.status(401).send({ ok: false, code: "TOO_MANY_REQUESTS", data: { nextLoginAttemptIn: attempt.nextLoginAttemptIn } });
        return res.status(401).send({ ok: false, code: ERRORS.PASSWORD_INVALID });
      }
      await resetLoginAttempts(this.model, user._id);

      if (newPassword !== verifyPassword) return res.status(422).send({ ok: false, code: ERRORS.PASSWORDS_NOT_MATCH });
      if (newPassword === password) return res.status(401).send({ ok: false, code: ERRORS.NEW_PASSWORD_IDENTICAL_PASSWORD });

      const passwordChangedAt = Date.now();
      user.set({ password: newPassword, passwordChangedAt, loginAttempts: 0 });
      await user.save();

      const token = jwt.sign({ __v: JWT_SIGNIN_VERSION, _id: user.id, lastLogoutAt: user.lastLogoutAt, passwordChangedAt }, config.JWT_SECRET, {
        expiresIn: JWT_SIGNIN_MAX_AGE_SEC,
      });
      if (isYoung(user)) {
        setSessionCookie(res, "jwt_young", token, COOKIE_SIGNIN_MAX_AGE_MS);
        user.acl = await getAcl({ ...user, roles: [ROLE_JEUNE] });
      } else if (isReferent(user)) {
        setSessionCookie(res, "jwt_ref", token, COOKIE_SIGNIN_MAX_AGE_MS);
        user.acl = await getAcl(user);
      }

      return res.status(200).send({ ok: true, user: isYoung(user) ? serializeYoung(user, user) : serializeReferent(user) });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  async forgotPassword(req, res, cta) {
    const { error, value } = Joi.object({ email: Joi.string().lowercase().trim().email().required() }).unknown().validate(req.body);
    if (error) return res.status(404).send({ ok: false, code: ERRORS.EMAIL_OR_PASSWORD_INVALID });

    const { email } = value;

    try {
      const user = await this.model.findOne({ email, deletedAt: { $exists: false } });
      // Rôle décommissionné (GOO-56, P24) : même réponse « neutre » que pour un compte désactivé,
      // pour ne pas transformer cette route en oracle sur le rôle du compte (M66).
      if (!user || user?.status === ReferentStatus.INACTIVE || (isReferent(user) && isDecommissionedRole(user))) return res.status(200).send({ ok: true });
      // Comptes volontaires fermés : même réponse neutre, et aucun lien envoyé.
      if (isYoung(user) && isYoungAccessClosed()) return res.status(200).send({ ok: true });

      await this.sendPasswordResetLink(user, cta);

      return res.status(200).send({ ok: true });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }

  /**
   * Un jeton encore valable au moins PASSWORD_RESET_TOKEN_MIN_REMAINING_MS est renvoyé tel quel, avec
   * son échéance d'origine. Sinon, chaque demande écrasait le jeton précédent : le volontaire en
   * réinitialisation imposée reçoit un lien à la connexion, clique aussitôt sur « Mot de passe oublié »,
   * puis ouvre le premier e-mail arrivé — mort. Logs de prod du 1er au 5/11/2026 : 29 % de premières
   * tentatives refusées (400) après une connexion refusée, 0 % sans.
   *
   * Sécurité inchangée : le jeton part vers la même adresse, sa durée de vie n'est pas prolongée,
   * les quotas d'envoi restent ceux de la route.
   */
  async sendPasswordResetLink(user, cta: string) {
    const expiresAt = user.forgotPasswordResetExpires ? new Date(user.forgotPasswordResetExpires).getTime() : 0;
    let token = user.forgotPasswordResetToken;
    if (!token || expiresAt - Date.now() < PASSWORD_RESET_TOKEN_MIN_REMAINING_MS) {
      token = crypto.randomBytes(20).toString("hex");
      user.set({ forgotPasswordResetToken: token, forgotPasswordResetExpires: Date.now() + COOKIE_SIGNIN_MAX_AGE_MS });
    }
    // Sauvegarde dans les deux cas : l'appelant de la réinitialisation imposée compte dessus, et le temps
    // de réponse reste le même qu'un jeton soit créé ou renvoyé (PM5).
    await user.save();

    // PM5 (25/09/2026) : l'appel Brevo n'est plus attendu avant de répondre — sinon la présence ou
    // l'absence d'un compte se lit dans le temps de réponse (branche `!user` de forgotPassword, immédiate).
    sendTemplate(SENDINBLUE_TEMPLATES.FORGOT_PASSWORD, {
      emailTo: [{ name: `${user.firstName} ${user.lastName}`, email: user.email }],
      params: { cta: `${cta}?token=${token}` },
    }).catch(capture);
  }

  /**
   * Réinitialisation imposée : envoie le lien, sauf s'il vient de partir (tentatives répétées ou
   * double clic), pour ne pas inonder la boîte du titulaire ni invalider le lien qu'il vient de recevoir.
   */
  async sendRequiredPasswordReset(user) {
    const sentAt = user.forgotPasswordResetExpires ? new Date(user.forgotPasswordResetExpires).getTime() - COOKIE_SIGNIN_MAX_AGE_MS : 0;
    if (user.forgotPasswordResetToken && Date.now() - sentAt < PASSWORD_RESET_RESEND_DELAY_MS) {
      await user.save();
      return;
    }
    await this.sendPasswordResetLink(user, `${isYoung(user) ? config.APP_URL : config.ADMIN_URL}/auth/reset`);
  }

  async forgotPasswordReset(req, res) {
    const { error, value } = Joi.object({ password: Joi.string().required(), token: Joi.string().min(16).required() })
      .unknown()
      .validate(req.body);

    if (error) {
      if (error.details.find((e) => e.path === ("password" as any))) return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_NOT_VALIDATED });
      return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_TOKEN_EXPIRED_OR_INVALID });
    }

    const { token, password } = value;
    if (!validatePassword(password)) return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_NOT_VALIDATED });

    try {
      const user = await this.model.findOne({
        forgotPasswordResetToken: token,
        forgotPasswordResetExpires: { $gt: Date.now() },
        deletedAt: { $exists: false },
      });
      if (!user) return res.status(400).send({ ok: false, code: ERRORS.PASSWORD_TOKEN_EXPIRED_OR_INVALID });
      const match = await user.comparePassword(password);
      if (match) return res.status(401).send({ ok: false, code: ERRORS.NEW_PASSWORD_IDENTICAL_PASSWORD });
      if ([ROLES.REFERENT_DEPARTMENT, ROLES.REFERENT_REGION].includes(user.role) && !user.registredAt) {
        user.registredAt = Date.now();
      }

      user.password = password;
      user.forgotPasswordResetToken = "";
      user.forgotPasswordResetExpires = "";
      user.passwordResetRequired = false;
      user.passwordChangedAt = Date.now();
      // Le verrou posé par les échecs tombe avec le mot de passe qu'il protégeait (SNU-157) : sinon
      // le nouveau mot de passe, juste, est refusé comme faux (PM5) jusqu'à l'échéance du blocage.
      // Le lien prouve la possession de la boîte mail ; le mot de passe posé n'est connu de personne d'autre.
      user.loginAttempts = 0;
      user.nextLoginAttemptIn = null;
      await user.save();
      return res.status(200).send({ ok: true });
    } catch (error) {
      capture(error);
      return res.status(500).send({ ok: false, code: ERRORS.SERVER_ERROR });
    }
  }
}

export default Auth;
