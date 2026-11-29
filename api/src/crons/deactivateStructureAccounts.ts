import { ROLES, ReferentStatus, getUserRoles } from "snu-lib";

import { ReferentModel } from "../models";
import { capture } from "../sentry";
import { logger } from "../logger";
import slack from "../slack";

/**
 * Fermeture des comptes de structure : à partir du 1er décembre 2026 à minuit, heure de
 * Paris, les responsables et superviseurs de structure n'ont plus accès à la plateforme.
 *
 * Le cron n'est planifié que cette nuit-là (30 novembre, 23h00 UTC). Un compte de structure
 * invité après coup par un référent n'est donc pas refermé : relancer le handler à la main le
 * ferait, il ignore les comptes déjà désactivés et ne fait rien avant la date de fermeture.
 *
 * Passer le compte à INACTIVE suffit à tout couper, les contrôles existent déjà : connexion
 * refusée (auth.ts), sessions ouvertes rejetées (passport.ts), invitation en cours révoquée
 * (hook `pre("save")` du modèle), mot de passe oublié sans effet, notifications aux tuteurs tues.
 */
export const STRUCTURE_ACCOUNTS_CLOSING_DATE = new Date("2026-11-30T23:00:00.000Z");

const STRUCTURE_ROLES: string[] = [ROLES.RESPONSIBLE, ROLES.SUPERVISOR];

export const handler = async (now: Date = new Date()): Promise<void> => {
  if (now < STRUCTURE_ACCOUNTS_CLOSING_DATE) return;

  let deactivated = 0;
  const failures: string[] = [];
  try {
    const cursor = ReferentModel.find({
      status: { $ne: ReferentStatus.INACTIVE },
      $or: [{ role: { $in: STRUCTURE_ROLES } }, { roles: { $in: STRUCTURE_ROLES } }],
    }).cursor();

    await cursor.eachAsync(async (referent) => {
      // `roles[]` prime sur `role` quand il est renseigné : on juge sur le rôle effectif, pour ne
      // pas fermer un compte passé sur un autre rôle dont l'ancien champ serait resté en place.
      if (!getUserRoles(referent).some((role) => STRUCTURE_ROLES.includes(role))) return;
      try {
        referent.set({ status: ReferentStatus.INACTIVE });
        await referent.save({ fromUser: { firstName: "Cron deactivateStructureAccounts" } });
        deactivated++;
      } catch (e) {
        capture(e);
        failures.push(referent._id.toString());
      }
    });
  } catch (e) {
    capture(e);
    slack.error({ title: "Désactivation des comptes de structure", text: `Interrompue après ${deactivated} compte(s) : ${(e as Error).message}` });
    throw e;
  }

  logger.info(`deactivateStructureAccounts: ${deactivated} compte(s) désactivé(s), ${failures.length} échec(s)`);
  if (deactivated > 0 || failures.length > 0) {
    slack.info({ title: "Désactivation des comptes de structure", text: `${deactivated} compte(s) désactivé(s), ${failures.length} échec(s)` });
  }
  // L'échec remonte pour que la file relance le cron : les comptes déjà fermés sont ignorés.
  if (failures.length > 0) throw new Error(`deactivateStructureAccounts: ${failures.length} compte(s) non désactivé(s)`);
};
