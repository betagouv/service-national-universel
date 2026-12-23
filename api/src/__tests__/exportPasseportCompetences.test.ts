import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

import { avoidPortalAntivirus, toParisDay, toPassage, toXsdName, YoungForPasseport } from "../scripts/exportPasseportCompetences.helpers";
import { buildQuery, exportPasseport, ExportConfig, readConfig, validateAgainstXsd } from "../scripts/exportPasseportCompetences";

const young = (fields: Partial<YoungForPasseport> = {}): YoungForPasseport => ({
  _id: "65f000000000000000000001",
  firstName: "Zoé",
  lastName: "Martin-Dupré",
  birthdateAt: new Date("2007-06-13T11:00:00.000Z"),
  birthCity: "Saint-Étienne",
  birthCityZip: "42000",
  birthCountry: "France",
  statusPhase2ValidatedAt: new Date("2026-05-02T09:00:00.000Z"),
  ...fields,
});

const passageOf = (fields: Partial<YoungForPasseport> = {}) => {
  const input = young(fields);
  const result = toPassage(input, 2, input.statusPhase2ValidatedAt);
  if (!result.ok) throw new Error(result.reason);
  return result.passage;
};

const reasonOf = (fields: Partial<YoungForPasseport>) => {
  const input = young(fields);
  const result = toPassage(input, 2, input.statusPhase2ValidatedAt);
  return result.ok ? null : result.reason;
};

const hasXmllint = (() => {
  try {
    execFileSync("xmllint", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("toXsdName", () => {
  it.each([
    ["  Léa  Rose ", "Léa Rose"],
    ["D’Almeida", "D'Almeida"],
    ["Lebœuf", "Leboeuf"],
    ["Šimić", "Simic"],
    ["St. Jean", "St Jean"],
    ["Le\u0301a", "Léa"],
    ["Martin - Dupré", "Martin-Dupré"],
    ["Martin -Dupré – Roux", "Martin-Dupré-Roux"],
  ])("normalise %s", (input, expected) => expect(toXsdName(input)).toBe(expected));

  it.each(["", "   ", "-", "Martin2", "Martin (Dupont)", "李", "a".repeat(61), undefined, null])("refuse %s", (input) => expect(toXsdName(input)).toBeNull());
});

describe("avoidPortalAntivirus", () => {
  it.each([
    ["DEL GUERI-MATTA", "DEL GUERI MATTA"],
    ["DELMAS-ROUX", "DELMAS-ROUX"],
    ["MARTIN--DUPRE", "MARTIN-DUPRE"],
    ["-MARTIN-", "MARTIN"],
    ["ROUX-D'ARC", "ROUX D'ARC"],
    ["Villeneuve-d'Ascq", "Villeneuve d'Ascq"],
  ])("%s → %s", (input, expected) => expect(avoidPortalAntivirus(input)).toBe(expected));

  it("s'applique aux noms, prénoms et communes", () => {
    expect(passageOf({ lastName: "DEL GUERI-MATTA", firstName: "Anne--Lou-", birthCity: "Villeneuve-d’Ascq" })).toMatchObject({
      nomNaissance: "DEL GUERI MATTA",
      prenoms: ["Anne-Lou"],
      libelleCommuneNaissance: "Villeneuve d'Ascq",
    });
  });
});

describe("toParisDay", () => {
  it.each([
    ["2007-06-13T11:00:00.000Z", "2007-06-13"],
    ["2007-06-13T00:00:00.000Z", "2007-06-13"],
    ["2007-06-12T22:00:00.000Z", "2007-06-13"],
    ["2007-12-31T23:00:00.000Z", "2008-01-01"],
  ])("%s → %s", (input, expected) => expect(toParisDay(new Date(input))).toBe(expected));
});

describe("toPassage", () => {
  it("reprend l'idTechnique des dépôts de mars 2026", () => {
    expect(passageOf().idTechnique).toBe("65f000000000000000000001-2");
  });

  it("sépare les prénoms saisis avec une virgule", () => {
    expect(passageOf({ firstName: "Jean, Paul,Marie, Luc" }).prenoms).toEqual(["Jean", "Paul", "Marie"]);
  });

  it.each([
    ["Idriss Kélian", ["Idriss", "Kélian"]],
    ["  Jean  Paul Marie Luc ", ["Jean", "Paul", "Marie"]],
    ["Anne - Lou", ["Anne-Lou"]],
    ["Anne - Lou, Zoé", ["Anne-Lou", "Zoé"]],
  ])("sépare les prénoms saisis dans le même champ : %s", (firstName, expected) => {
    expect(passageOf({ firstName }).prenoms).toEqual(expected);
  });

  it("n'envoie le code postal que pour une naissance en France", () => {
    expect(passageOf()).toMatchObject({ codePostalNaissance: "42000", libellePaysNaissance: undefined });
    expect(passageOf({ birthCountry: "Maroc", birthCity: "Rabat", birthCityZip: "10000" })).toMatchObject({
      codePostalNaissance: undefined,
      libelleCommuneNaissance: "Rabat",
      libellePaysNaissance: "Maroc",
    });
  });

  it("rejette les données obligatoires manquantes", () => {
    expect(reasonOf({ lastName: "" })).toBe("NOM_INVALIDE");
    expect(reasonOf({ firstName: "123" })).toBe("PRENOM_INVALIDE");
    expect(reasonOf({ birthdateAt: null })).toBe("DATE_NAISSANCE_INVALIDE");
    expect(reasonOf({ birthdateAt: new Date("0207-01-01") })).toBe("DATE_NAISSANCE_INVALIDE");
    expect(reasonOf({ statusPhase2ValidatedAt: undefined })).toBe("DATE_VALIDATION_ABSENTE");
  });
});

describe("readConfig", () => {
  const env = { CDC_ID_CLIENT: "00XXX000", CDC_ID_CONTRAT: "XXXXXX000000", MODALITE_ACCES: "CANDIDAT_LIBRE", OUT_DIR: "/tmp/x" };

  it("lit les valeurs par défaut", () => {
    expect(readConfig(env)).toMatchObject({ maxPerFile: 10000, limit: undefined, validatedSince: undefined, excludeSent: false });
  });

  it.each([
    { CDC_ID_CLIENT: "" },
    { CDC_ID_CONTRAT: "" },
    { MODALITE_ACCES: "AUTRE" },
    { OUT_DIR: "" },
    { VALIDATED_SINCE: "2026-02-30" },
    { EXCLUDE_SENT: "oui" },
    { LIMIT: "0" },
  ])("refuse %j", (override) => expect(() => readConfig({ ...env, ...override })).toThrow());
});

describe("buildQuery", () => {
  it("cible les phases 2 validées, hors dossiers supprimés ou anonymisés", () => {
    expect(buildQuery({ excludeSent: false })).toEqual({ statusPhase2: "VALIDATED", status: { $ne: "DELETED" }, anonymized: { $ne: true } });
  });

  it("applique les filtres facultatifs", () => {
    const validatedSince = new Date("2026-03-04");
    expect(buildQuery({ validatedSince, excludeSent: true })).toMatchObject({ statusPhase2ValidatedAt: { $gte: validatedSince }, passeportPhase2SentAt: null });
  });
});

(hasXmllint ? describe : describe.skip)("exportPasseport (contrôle XSD réel)", () => {
  let root: string;
  let config: ExportConfig;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "passeport-"));
    config = { idClient: "00XXX000", idContrat: "XXXXXX000000", modaliteAcces: "CANDIDAT_LIBRE", outDir: path.join(root, "out"), maxPerFile: 2, excludeSent: false };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  async function* cursor(youngs: YoungForPasseport[]) {
    yield* youngs;
  }

  it("découpe les fichiers, les valide et liste les rejets sans nom", async () => {
    const result = await exportPasseport(
      cursor([
        young({ _id: "a" }),
        young({ _id: "b", birthCity: "L'Haÿ & <Roses>" }),
        young({ _id: "c", lastName: "Secret2" }),
        young({ _id: "d", birthCity: undefined, birthCityZip: undefined, birthCountry: undefined, firstName: "Jean, Paul" }),
      ]),
      config,
    );
    expect(result).toMatchObject({ read: 4, exported: 3, rejected: 1 });
    expect(result.files.map((file) => path.basename(file))).toEqual(["passeport-phase2-001.xml", "passeport-phase2-002.xml"]);
    expect(fs.readFileSync(path.join(config.outDir, "passeport-phase2-rejets.csv"), "utf8")).toBe("youngId,raison\nc,NOM_INVALIDE\n");
    const [first, second] = result.files.map((file) => fs.readFileSync(file, "utf8"));
    expect(first).toContain("<cpf:type>BADGE</cpf:type><cpf:code>BADGE16</cpf:code>");
    expect(first).toContain("L'Haÿ &amp; &lt;Roses&gt;");
    expect(first.match(/<cpf:idFlux>.*<\/cpf:idFlux>/)?.[0]).not.toBe(second.match(/<cpf:idFlux>.*<\/cpf:idFlux>/)?.[0]);
    expect(fs.statSync(result.files[0]).mode & 0o777).toBe(0o600);
  });

  it("refuse un dossier de sortie non vide", async () => {
    fs.mkdirSync(config.outDir);
    fs.writeFileSync(path.join(config.outDir, "ancien.xml"), "");
    await expect(exportPasseport(cursor([young()]), config)).rejects.toThrow("n'est pas vide");
  });

  it("signale un fichier non conforme", () => {
    const file = path.join(root, "faux.xml");
    fs.writeFileSync(file, "<faux/>");
    expect(() => validateAgainstXsd(file)).toThrow("n'est pas conforme au XSD");
  });
});
