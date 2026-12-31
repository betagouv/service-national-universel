/**
 * Transformation jeune SNU → passage de certification du Passeport de compétences
 * (Caisse des Dépôts), au format XSD « création » en vigueur depuis le 03/12/2026.
 * Fonctions pures : aucune lecture de base ni écriture de fichier ici.
 */

export const NAMESPACE = "urn:cdc:cpf:pc5:schema:creation:1.0.0";

// Codes attribués au SNU par la Caisse des Dépôts. Le suffixe est celui des idTechnique déjà
// déposés en mars 2026 : le conserver évite de créer des doublons côté Caisse des Dépôts.
export const BADGES = {
  1: { code: "BADGE15", suffix: "1" },
  2: { code: "BADGE16", suffix: "2" },
} as const;

export type Phase = keyof typeof BADGES;

export const MODALITES_ACCES = [
  "FORMATION_INITIALE_HORS_APPRENTISSAGE",
  "FORMATION_INITIALE_APPRENTISSAGE",
  "FORMATION_CONTINUE_HORS_CONTRAT_DE_PROFESSIONNALISATION",
  "FORMATION_CONTINUE_CONTRAT_DE_PROFESSIONNALISATION",
  "EQUIVALENCE_DIPLOME_ETRANGER",
  "CANDIDAT_LIBRE",
  "CONGES_VAE",
  "VAE_CLASSIQUE",
] as const;

export type ModaliteAcces = (typeof MODALITES_ACCES)[number];

export type YoungForPasseport = {
  _id: unknown;
  firstName?: string | null;
  lastName?: string | null;
  birthdateAt?: Date | null;
  birthCity?: string | null;
  birthCityZip?: string | null;
  birthCountry?: string | null;
  statusPhase2ValidatedAt?: Date | null;
};

export type RejectReason = "NOM_INVALIDE" | "PRENOM_INVALIDE" | "DATE_NAISSANCE_INVALIDE" | "DATE_VALIDATION_ABSENTE";

export type Passage = {
  idTechnique: string;
  dateDebutValidite: string;
  nomNaissance: string;
  prenoms: string[];
  naissance: { annee: number; mois: number; jour: number };
  codePostalNaissance?: string;
  libelleCommuneNaissance?: string;
  libellePaysNaissance?: string;
};

export type PassageResult = { ok: true; passage: Passage } | { ok: false; reason: RejectReason };

const NAME_PATTERN = /^[-A-Za-zÀ-ÖØ-öø-ÿ' ]{1,60}$/;
const LABEL_MAX_LENGTH = 40;

const SPECIAL_LETTERS: Record<string, string> = { œ: "oe", Œ: "OE", ł: "l", Ł: "L", đ: "d", Đ: "D", ı: "i" };

/** Ramène un nom au jeu de caractères accepté par le XSD, ou null si c'est impossible. */
export function toXsdName(value?: string | null): string | null {
  const cleaned = (value ?? "")
    .normalize("NFC")
    .replace(/[‘’ʼ`´]/g, "'")
    .replace(/[‐‑‒–—]/g, "-")
    .replace(/[œŒłŁđĐı]/g, (letter) => SPECIAL_LETTERS[letter])
    .replace(/[^\x00-\xFF]/g, (letter) => letter.normalize("NFD").replace(/\p{M}/gu, ""))
    .replace(/[.\s]+/g, " ")
    // « A - B » : les 86 noms ou prénoms ainsi écrits ont tous été refusés au dépôt du 22/12/2026.
    .replace(/ ?- ?/g, "-")
    .trim();
  const safe = avoidPortalAntivirus(cleaned);
  return NAME_PATTERN.test(safe) && /\p{L}/u.test(safe) ? safe : null;
}

/**
 * L'antivirus du portail rejette le fichier entier s'il y trouve « -- », « >- », « -< », « -D' » ou « DEL »
 * (réponse de la Caisse des Dépôts du 02/03/2026). « >- » et « -< » viennent d'un champ qui commence ou finit
 * par un tiret. Pour « DEL », retirer les tirets du nom a suffi en mars (ex. fictif : DEL GUERI-MATTA).
 */
export function avoidPortalAntivirus(value: string): string {
  const cleaned = value
    .replace(/-{2,}/g, "-")
    .replace(/-(?=D')/gi, " ")
    .replace(/^[-\s]+|[-\s]+$/g, "");
  return /\bDEL\b/i.test(cleaned) ? cleaned.replace(/-/g, " ") : cleaned;
}

const parisDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" });

/** Jour calendaire à Paris (AAAA-MM-JJ) : les dates sont stockées à minuit local, minuit UTC ou 11 h UTC selon leur origine. */
export function toParisDay(date?: Date | null): string | null {
  if (!date || Number.isNaN(date.getTime())) return null;
  return parisDay.format(date);
}

function toLabel(value?: string | null): string | undefined {
  const label = (value ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[‘’ʼ`´]/g, "'")
    .replace(/\s+/g, " ")
    .slice(0, LABEL_MAX_LENGTH);
  return avoidPortalAntivirus(label) || undefined;
}

/**
 * Sépare les prénoms saisis dans un même champ, par virgule, point-virgule ou espace. Envoyés d'un bloc dans
 * prenom1, « A B » a été refusé 76 fois sur 84 au dépôt du 22/12/2026 (titulaire non reconnu).
 */
export function splitFirstNames(value?: string | null): string[] {
  return (value ?? "")
    .replace(/\s*[-‐‑‒–—]\s*/g, "-")
    .split(/[,;\s]+/)
    .filter(Boolean);
}

export function toPassage(young: YoungForPasseport, phase: Phase, validatedAt?: Date | null): PassageResult {
  const nomNaissance = toXsdName(young.lastName);
  if (!nomNaissance) return { ok: false, reason: "NOM_INVALIDE" };

  const rawFirstNames = splitFirstNames(young.firstName);
  const prenoms = rawFirstNames.slice(0, 3).map(toXsdName);
  if (!prenoms.length || prenoms.some((prenom) => !prenom)) return { ok: false, reason: "PRENOM_INVALIDE" };

  const birthDay = toParisDay(young.birthdateAt);
  const [annee, mois, jour] = (birthDay ?? "").split("-").map(Number);
  if (!birthDay || annee < 1900 || annee > 2099) return { ok: false, reason: "DATE_NAISSANCE_INVALIDE" };

  const dateDebutValidite = toParisDay(validatedAt);
  if (!dateDebutValidite) return { ok: false, reason: "DATE_VALIDATION_ABSENTE" };

  const country = toLabel(young.birthCountry);
  const bornAbroad = Boolean(country && country.toUpperCase() !== "FRANCE");
  const zip = (young.birthCityZip ?? "").trim();

  return {
    ok: true,
    passage: {
      idTechnique: `${young._id}-${BADGES[phase].suffix}`,
      dateDebutValidite,
      nomNaissance,
      prenoms: prenoms as string[],
      naissance: { annee, mois, jour },
      // Les codes INSEE (commune, pays) sont facultatifs et absents de la base : on ne les devine pas.
      codePostalNaissance: !bornAbroad && /^\d{5}$/.test(zip) ? zip : undefined,
      libelleCommuneNaissance: toLabel(young.birthCity),
      libellePaysNaissance: bornAbroad ? country : undefined,
    },
  };
}

export function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const tag = (name: string, value?: string | number) => (value === undefined ? "" : `<cpf:${name}>${escapeXml(String(value))}</cpf:${name}>`);

function passageXml(passage: Passage, modaliteAcces: ModaliteAcces): string {
  const codePostal = passage.codePostalNaissance
    ? `<cpf:codeCommuneNaissance><cpf:codePostalNaissance>${tag("codePostal", passage.codePostalNaissance)}</cpf:codePostalNaissance></cpf:codeCommuneNaissance>`
    : "";
  return [
    "<cpf:passageCertification>",
    tag("idTechnique", passage.idTechnique),
    tag("obtentionCertification", "PAR_ADMISSION"),
    tag("dateDebutValidite", passage.dateDebutValidite),
    `<cpf:modalitesInscription>${tag("modaliteAcces", modaliteAcces)}</cpf:modalitesInscription>`,
    "<cpf:identificationTitulaire><cpf:titulaire>",
    tag("nomNaissance", passage.nomNaissance),
    ...passage.prenoms.map((prenom, index) => tag(`prenom${index + 1}`, prenom)),
    tag("anneeNaissance", passage.naissance.annee),
    tag("moisNaissance", passage.naissance.mois),
    tag("jourNaissance", passage.naissance.jour),
    codePostal,
    tag("libelleCommuneNaissance", passage.libelleCommuneNaissance),
    tag("libellePaysNaissance", passage.libellePaysNaissance),
    "</cpf:titulaire></cpf:identificationTitulaire>",
    "</cpf:passageCertification>",
  ].join("");
}

export type FluxOptions = {
  idFlux: string;
  idClient: string;
  idContrat: string;
  phase: Phase;
  modaliteAcces: ModaliteAcces;
};

export function buildFluxXml(passages: Passage[], { idFlux, idClient, idContrat, phase, modaliteAcces }: FluxOptions): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<cpf:fluxCreation xmlns:cpf="${NAMESPACE}">`,
    tag("idFlux", idFlux),
    `<cpf:emetteur>${tag("idClient", idClient)}<cpf:certificateurs><cpf:certificateur>`,
    tag("idClient", idClient),
    tag("idContrat", idContrat),
    `<cpf:certifications><cpf:certification>${tag("type", "BADGE")}${tag("code", BADGES[phase].code)}<cpf:passageCertifications>`,
    ...passages.map((passage) => passageXml(passage, modaliteAcces)),
    "</cpf:passageCertifications></cpf:certification></cpf:certifications>",
    "</cpf:certificateur></cpf:certificateurs></cpf:emetteur>",
    "</cpf:fluxCreation>",
    "",
  ].join("\n");
}
