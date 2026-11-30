import { getAcl } from "./services/iam/Permission.service";
import { Request } from "express";
import passport from "passport";
import { Strategy as JwtStrategy, ExtractJwt, VerifiedCallback } from "passport-jwt";
import { Model } from "mongoose";
import Joi from "joi";

import { ROLES, ROLE_JEUNE, ReferentStatus, isDecommissionedRole } from "snu-lib";

import { YoungModel, ReferentModel } from "./models";
import { checkJwtSigninVersion } from "./jwt-options";
import { config } from "./config";
import { capture } from "./sentry";
import { isYoung } from "./utils";
import { isReferentAccessAllowed } from "./featureFlag/adminAccessRestriction";
import { isYoungAccessAllowed } from "./young/youngAccessClosure";

interface JwtPayload {
  __v: string;
  _id: string;
  passwordChangedAt: Date | null;
  lastLogoutAt: Date | null;
}

function getToken(req: Request): string | null {
  let token = ExtractJwt.fromAuthHeaderWithScheme("JWT")(req);

  // * On first call after refresh, the token is only in the cookie
  // La base de connaissance publique n'a pas accès à la session : une XSS sur support.snu.gouv.fr
  // agirait sinon avec le compte de chaque lecteur connecté (FH16). Seules /signin/token et
  // /signin/logout lisent le cookie pour elle (controllers/signin.js).
  if (!token) {
    const origin = req.get("Origin");
    if (origin === config.APP_URL) token = req.cookies.jwt_young;
    else if (origin === config.ADMIN_URL) token = req.cookies.jwt_ref;
  }
  return token;
}

async function validateUser(userModel: Model<any>, jwtPayload: JwtPayload, done: VerifiedCallback, role?: string) {
  try {
    const { error, value } = Joi.object({
      __v: Joi.string().required(),
      _id: Joi.string().required(),
      _impersonateId: Joi.string().allow(null),
      passwordChangedAt: Joi.date().allow(null),
      lastLogoutAt: Joi.date().allow(null),
    }).validate(jwtPayload, { stripUnknown: true });

    if (error) return done(null, false);
    if (!checkJwtSigninVersion(value)) return done(null, false);

    const user = await userModel.findById(value._id);
    if (user) {
      // Compte supprimé/anonymisé : on rejette même un JWT encore valide, pour invalider
      // les sessions existantes (un jeune connecté avant anonymisation ne doit plus l'être).
      if (user.status === "DELETED" || user.anonymized) return done(null, false);
      // Compte référent désactivé : la connexion le refuse déjà, mais un JWT émis avant la
      // désactivation restait valable jusqu'à son expiration (GOO-5).
      if (userModel === ReferentModel && user.status === ReferentStatus.INACTIVE) return done(null, false);
      // Verrouillage temporaire : coupe aussi les sessions ouvertes avant son activation, et le
      // SSO support qui passe par cette session. En impersonation, l'administrateur réel est contrôlé.
      if (userModel === ReferentModel && !(await isReferentAccessAllowed(user._id.toString(), value._impersonateId))) return done(null, false);
      // Comptes volontaires fermés : plus aucune session, sauf celle d'un modérateur qui prend la
      // place du volontaire.
      if (userModel === YoungModel && !isYoungAccessAllowed(value._impersonateId)) return done(null, false);
      // Rôle décommissionné (GOO-56, P24) : plus aucune session, même sur un JWT encore valide et
      // un compte resté ACTIVE (recensement en cours avant P25).
      if (userModel === ReferentModel && isDecommissionedRole(user)) return done(null, false);

      const passwordMatch = user.passwordChangedAt?.getTime() === value.passwordChangedAt?.getTime();
      const logoutMatch = user.lastLogoutAt?.getTime() === value.lastLogoutAt?.getTime();

      if (passwordMatch && logoutMatch && (!role || user.role === role)) {
        if (value._impersonateId) {
          user.impersonateId = value._impersonateId;
          // PL7 (lot P27) : l'usurpateur est toujours un référent (admin), même quand la cible
          // impersonée est un jeune — chercher dans `userModel` (YoungModel dans ce cas) ne le
          // trouvait jamais, et `impersonatedBy` restait vide : aucune trace de l'auteur réel.
          const impersonateUser = await ReferentModel.findById(value._impersonateId);
          if (impersonateUser) {
            user.impersonatedBy = impersonateUser;
          }
        }
        if (user.role || user.roles?.length) {
          user.acl = await getAcl(user);
        } else if (isYoung(user)) {
          user.acl = await getAcl({ roles: [ROLE_JEUNE] });
        }
        return done(null, user);
      }
    }
  } catch (error) {
    capture(error);
  }
  return done(null, false);
}

function initPassport(): void {
  const opts = {
    jwtFromRequest: getToken,
    secretOrKey: config.JWT_SECRET,
  };

  passport.use("young", new JwtStrategy(opts, (jwtPayload, done) => validateUser(YoungModel, jwtPayload, done)));
  passport.use("referent", new JwtStrategy(opts, (jwtPayload, done) => validateUser(ReferentModel, jwtPayload, done)));
  passport.use("admin", new JwtStrategy(opts, (jwtPayload, done) => validateUser(ReferentModel, jwtPayload, done, ROLES.ADMIN)));
  passport.use("dsnj", new JwtStrategy(opts, (jwtPayload, done) => validateUser(ReferentModel, jwtPayload, done, ROLES.DSNJ)));
  passport.use("injep", new JwtStrategy(opts, (jwtPayload, done) => validateUser(ReferentModel, jwtPayload, done, ROLES.INJEP)));
}

export { initPassport, getToken, validateUser };
