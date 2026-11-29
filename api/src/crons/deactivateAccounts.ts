import { ReferentStatus, ReferentType, getUserRoles } from "snu-lib";

import { ReferentModel } from "../models";
import { capture } from "../sentry";
import { logger } from "../logger";
import slack from "../slack";

type AccountsClosure = {
  /** Nom du cron, repris dans l'historique des comptes, les logs et Slack. */
  name: string;
  /** Libellé lisible de la population fermée, pour Slack. */
  label: string;
  closingDate: Date;
  /** Décide, sur les rôles effectifs du compte, s'il doit être fermé. */
  isTargeted: (roles: string[]) => boolean;
};

/**
 * Fermeture d'une population de comptes à une date donnée (fin du SNU).
 *
 * Sans effet avant `closingDate`. Passer le compte à INACTIVE suffit à tout couper, les contrôles
 * existent déjà : connexion refusée (auth.ts), sessions ouvertes rejetées (passport.ts),
 * invitation en cours révoquée (hook `pre("save")` du modèle), mot de passe oublié sans effet,
 * notifications aux tuteurs tues.
 *
 * Relançable sans risque : les comptes déjà désactivés sont ignorés.
 */
export const deactivateAccounts = async ({ name, label, closingDate, isTargeted }: AccountsClosure, now: Date = new Date()): Promise<void> => {
  if (now < closingDate) return;

  let deactivated = 0;
  const failures: string[] = [];
  try {
    const cursor = ReferentModel.find({ status: { $ne: ReferentStatus.INACTIVE } }).cursor();

    await cursor.eachAsync(async (referent) => {
      // `roles[]` prime sur `role` quand il est renseigné : on juge sur les rôles effectifs, ceux
      // que l'authentification retient, et non sur un ancien champ resté en place.
      if (!isTargeted(getUserRoles(referent as Partial<ReferentType>))) return;
      try {
        referent.set({ status: ReferentStatus.INACTIVE });
        await referent.save({ fromUser: { firstName: `Cron ${name}` } });
        deactivated++;
      } catch (e) {
        capture(e);
        failures.push(referent._id.toString());
      }
    });
  } catch (e) {
    capture(e);
    slack.error({ title: `Désactivation des comptes ${label}`, text: `Interrompue après ${deactivated} compte(s) : ${(e as Error).message}` });
    throw e;
  }

  logger.info(`${name}: ${deactivated} compte(s) désactivé(s), ${failures.length} échec(s)`);
  if (deactivated > 0 || failures.length > 0) {
    slack.info({ title: `Désactivation des comptes ${label}`, text: `${deactivated} compte(s) désactivé(s), ${failures.length} échec(s)` });
  }
  // L'échec remonte pour que la file relance le cron : les comptes déjà fermés sont ignorés.
  if (failures.length > 0) throw new Error(`${name}: ${failures.length} compte(s) non désactivé(s)`);
};
