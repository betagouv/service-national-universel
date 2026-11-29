import { ROLES } from "snu-lib";

import { deactivateAccounts } from "./deactivateAccounts";

/**
 * Fermeture des comptes de structure : à partir du 1er décembre 2026 à minuit, heure de
 * Paris, les responsables et superviseurs de structure n'ont plus accès à la plateforme.
 *
 * Le cron n'est planifié que cette nuit-là (30 novembre, 23h00 UTC). Un compte de structure
 * invité après coup par un référent n'est pas refermé par ce cron ; il le sera par la fermeture
 * des comptes de référents, qui ne garde que les modérateurs.
 */
export const STRUCTURE_ACCOUNTS_CLOSING_DATE = new Date("2026-11-30T23:00:00.000Z");

const STRUCTURE_ROLES: string[] = [ROLES.RESPONSIBLE, ROLES.SUPERVISOR];

export const handler = (now: Date = new Date()): Promise<void> =>
  deactivateAccounts(
    {
      name: "deactivateStructureAccounts",
      label: "de structure",
      closingDate: STRUCTURE_ACCOUNTS_CLOSING_DATE,
      isTargeted: (roles) => roles.some((role) => STRUCTURE_ROLES.includes(role)),
    },
    now,
  );
