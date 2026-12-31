/**
 * Export XML des jeunes ayant validé leur phase 2, à déposer sur le Passeport de compétences
 * (portail des certificateurs de la Caisse des Dépôts), badge BADGE16 « ENGAGEMENT SNU ».
 *
 * Format : XSD « création » en vigueur depuis le 03/12/2026 (les anciens formats sont refusés), copié
 * dans passeportCompetences/. Source :
 * https://certificateurs.moncompteformation.gouv.fr/espace-public/refonte-des-fichiers-xsd-et-xml-ce-qui-change-en-2026
 *
 * Lecture seule côté SNU : n'écrit que des fichiers locaux, n'envoie rien. Chaque XML est contrôlé
 * contre le XSD avec xmllint (préinstallé sur macOS) ; le script échoue si un fichier n'est pas conforme.
 *
 * Sortie, dans OUT_DIR (dossier neuf ou vide) :
 *   passeport-phase2-001.xml, -002.xml…  ⚠ PII en clair : à transférer par canal chiffré puis à SUPPRIMER
 *   passeport-phase2-rejets.csv          jeunes non exportables (identifiant et raison, sans nom)
 *
 * Usage (depuis api/) :
 *   CDC_ID_CLIENT=... CDC_ID_CONTRAT=... MODALITE_ACCES=... OUT_DIR=~/passeport npx tsx src/scripts/exportPasseportCompetences.ts
 *
 * Options :
 *   VALIDATED_SINCE=AAAA-MM-JJ  seulement les phases 2 validées depuis cette date (minuit UTC)
 *   EXCLUDE_SENT=true           ignore les jeunes dont passeportPhase2SentAt est renseigné
 *   MAX_PER_FILE=10000          passages par fichier (le portail met des heures sur les gros fichiers)
 *   LIMIT=10                    limite le nombre de jeunes lus, pour un essai
 */
import { execFileSync } from "child_process";
import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";

import { YOUNG_STATUS, YOUNG_STATUS_PHASE2 } from "snu-lib";

import { logger } from "../logger";
import { YoungModel } from "../models";
import { closeDB, initDB } from "../mongo";
import { buildFluxXml, MODALITES_ACCES, ModaliteAcces, Passage, toPassage, YoungForPasseport } from "./exportPasseportCompetences.helpers";

const PHASE = 2;
const XSD_FILE = path.join(__dirname, "passeportCompetences", "certifications-cdc-creation.xsd");

export type ExportConfig = {
  idClient: string;
  idContrat: string;
  modaliteAcces: ModaliteAcces;
  outDir: string;
  maxPerFile: number;
  limit?: number;
  validatedSince?: Date;
  excludeSent: boolean;
};

function positiveInteger(name: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name}="${value}" : entier positif attendu.`);
  return parsed;
}

export function readConfig(env: NodeJS.ProcessEnv): ExportConfig {
  const { CDC_ID_CLIENT, CDC_ID_CONTRAT, MODALITE_ACCES, OUT_DIR, VALIDATED_SINCE, EXCLUDE_SENT, MAX_PER_FILE, LIMIT } = env;
  if (CDC_ID_CLIENT?.length !== 8) throw new Error("CDC_ID_CLIENT manquant ou invalide (8 caractères).");
  if (!CDC_ID_CONTRAT || CDC_ID_CONTRAT.length > 20) throw new Error("CDC_ID_CONTRAT manquant ou invalide (1 à 20 caractères).");
  const modaliteAcces = MODALITES_ACCES.find((modalite) => modalite === MODALITE_ACCES);
  if (!modaliteAcces) throw new Error(`MODALITE_ACCES manquante ou inconnue. Valeurs possibles : ${MODALITES_ACCES.join(", ")}.`);
  if (!OUT_DIR) throw new Error("OUT_DIR manquant.");
  if (EXCLUDE_SENT !== undefined && !["true", "false"].includes(EXCLUDE_SENT)) throw new Error(`EXCLUDE_SENT="${EXCLUDE_SENT}" : true ou false attendu.`);

  let validatedSince: Date | undefined;
  if (VALIDATED_SINCE !== undefined) {
    validatedSince = new Date(`${VALIDATED_SINCE}T00:00:00.000Z`);
    if (Number.isNaN(validatedSince.getTime()) || validatedSince.toISOString().slice(0, 10) !== VALIDATED_SINCE) {
      throw new Error(`VALIDATED_SINCE="${VALIDATED_SINCE}" : date AAAA-MM-JJ attendue.`);
    }
  }

  return {
    idClient: CDC_ID_CLIENT,
    idContrat: CDC_ID_CONTRAT,
    modaliteAcces,
    outDir: path.resolve(OUT_DIR),
    maxPerFile: positiveInteger("MAX_PER_FILE", MAX_PER_FILE ?? "10000"),
    limit: LIMIT === undefined ? undefined : positiveInteger("LIMIT", LIMIT),
    validatedSince,
    excludeSent: EXCLUDE_SENT === "true",
  };
}

export function buildQuery({ validatedSince, excludeSent }: Pick<ExportConfig, "validatedSince" | "excludeSent">) {
  return {
    statusPhase2: YOUNG_STATUS_PHASE2.VALIDATED,
    // Un dossier supprimé ou anonymisé ne porte plus la vraie identité du jeune.
    status: { $ne: YOUNG_STATUS.DELETED },
    anonymized: { $ne: true },
    ...(validatedSince && { statusPhase2ValidatedAt: { $gte: validatedSince } }),
    ...(excludeSent && { passeportPhase2SentAt: null }),
  };
}

export function validateAgainstXsd(file: string) {
  try {
    execFileSync("xmllint", ["--noout", "--nonet", "--huge", "--schema", XSD_FILE, file], { stdio: ["ignore", "ignore", "pipe"] });
  } catch (error: any) {
    if (error.code === "ENOENT") throw new Error("xmllint introuvable : l'installer (paquet libxml2-utils) puis relancer.");
    // stderr cite les valeurs fautives (noms) : on ne la journalise pas.
    throw new Error(`${file} n'est pas conforme au XSD. Détail : xmllint --noout --schema ${XSD_FILE} ${file}`);
  }
}

export async function exportPasseport(youngs: AsyncIterable<YoungForPasseport>, config: ExportConfig) {
  fs.mkdirSync(config.outDir, { recursive: true, mode: 0o700 });
  if (fs.readdirSync(config.outDir).length) throw new Error(`${config.outDir} n'est pas vide : choisir un dossier neuf pour ne pas mélanger deux exports.`);

  const files: string[] = [];
  const rejects: string[] = [];
  let read = 0;
  let exported = 0;
  let batch: Passage[] = [];

  const flush = () => {
    if (!batch.length) return;
    const file = path.join(config.outDir, `passeport-phase${PHASE}-${String(files.length + 1).padStart(3, "0")}.xml`);
    const xml = buildFluxXml(batch, { ...config, idFlux: randomUUID(), phase: PHASE });
    fs.writeFileSync(file, xml, { mode: 0o600, flag: "wx" });
    validateAgainstXsd(file);
    files.push(file);
    exported += batch.length;
    batch = [];
  };

  for await (const young of youngs) {
    read++;
    const result = toPassage(young, PHASE, young.statusPhase2ValidatedAt);
    if (!result.ok) {
      rejects.push(`${young._id},${result.reason}`);
      continue;
    }
    batch.push(result.passage);
    if (batch.length === config.maxPerFile) flush();
  }
  flush();

  if (rejects.length) {
    fs.writeFileSync(path.join(config.outDir, `passeport-phase${PHASE}-rejets.csv`), ["youngId,raison", ...rejects, ""].join("\n"), { mode: 0o600, flag: "wx" });
  }
  return { read, exported, rejected: rejects.length, files };
}

async function main() {
  const config = readConfig(process.env);
  await initDB();
  try {
    const query = YoungModel.find(buildQuery(config))
      .select({ firstName: 1, lastName: 1, birthdateAt: 1, birthCity: 1, birthCityZip: 1, birthCountry: 1, statusPhase2ValidatedAt: 1 })
      .sort({ _id: 1 });
    if (config.limit) query.limit(config.limit);
    const result = await exportPasseport(query.lean<YoungForPasseport>().cursor() as AsyncIterable<YoungForPasseport>, config);
    logger.info(
      `${result.read} jeunes lus, ${result.exported} exportés dans ${result.files.length} fichier(s) conformes au XSD, ${result.rejected} rejetés. Dossier : ${config.outDir}`,
    );
  } finally {
    await closeDB();
  }
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      logger.error(error);
      process.exit(1);
    });
}
