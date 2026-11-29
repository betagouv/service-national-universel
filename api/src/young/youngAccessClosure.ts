import { config } from "../config";

/**
 * Fermeture des comptes volontaires : à partir du 16 décembre 2026 à minuit, heure de Paris, un
 * volontaire ne peut plus se connecter ni garder une session ouverte.
 *
 * C'est un verrou par date et non une écriture compte par compte : les volontaires n'ont pas de
 * statut « désactivé », et rien ne doit pouvoir échouer la nuit de la fermeture.
 *
 * Un modérateur peut toujours « prendre la place » d'un volontaire : la session porte alors
 * l'identifiant de l'usurpateur, et c'est lui qui est autorisé.
 *
 * La date se surcharge par `YOUNG_ACCOUNTS_CLOSED_FROM` (date ISO). Sous jest le verrou est
 * inactif par défaut, pour que la suite ne dépende pas de la date du jour.
 */
export const YOUNG_ACCOUNTS_CLOSING_DATE = new Date("2026-12-15T23:00:00.000Z");

const getClosingDate = (): Date | null => {
  const configured = config.YOUNG_ACCOUNTS_CLOSED_FROM;
  if (configured === "") return null;
  const date = new Date(configured || "");
  // Valeur illisible : on retombe sur la date prévue plutôt que de laisser les comptes ouverts.
  return Number.isNaN(date.getTime()) ? YOUNG_ACCOUNTS_CLOSING_DATE : date;
};

export const isYoungAccessClosed = (now: Date = new Date()): boolean => {
  const closingDate = getClosingDate();
  return !!closingDate && now >= closingDate;
};

export const isYoungAccessAllowed = (impersonatorId?: string | null, now: Date = new Date()): boolean => !isYoungAccessClosed(now) || Boolean(impersonatorId);
