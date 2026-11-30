import { ROLES } from "snu-lib";

import { deactivateAccounts } from "./deactivateAccounts";

/**
 * Fermeture des comptes de référents : à partir du 16 décembre 2026 à minuit, heure de Paris,
 * seuls les modérateurs (rôle `admin`) gardent un accès à la plateforme.
 *
 * Tout compte dont les rôles effectifs ne comportent pas `admin` est désactivé : référents
 * régionaux et départementaux, DSNJ, INJEP, comptes de structure créés depuis leur propre
 * fermeture, et rôles déjà décommissionnés.
 *
 * Le cron n'est planifié que cette nuit-là (15 décembre, 23h00 UTC).
 */
export const REFERENT_ACCOUNTS_CLOSING_DATE = new Date("2026-12-15T23:00:00.000Z");

export const handler = (now: Date = new Date()): Promise<void> =>
  deactivateAccounts(
    {
      name: "deactivateReferentAccounts",
      label: "de référents (hors modérateurs)",
      closingDate: REFERENT_ACCOUNTS_CLOSING_DATE,
      isTargeted: (roles) => !roles.includes(ROLES.ADMIN),
    },
    now,
  );
