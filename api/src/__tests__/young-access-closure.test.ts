/**
 * Fermeture des comptes volontaires au 16 décembre 2026, minuit heure de Paris : plus de
 * connexion ni de session pour un volontaire, sauf prise de place par un modérateur.
 */
import request from "supertest";
import { ROLES } from "snu-lib";

import getAppHelper, { resetAppAuth } from "./helpers/app";
import { dbConnect, dbClose, clearDatabase } from "./helpers/db";
import getNewYoungFixture from "./fixtures/young";
import { createYoungHelper } from "./helpers/young";
import { createReferentHelper } from "./helpers/referent";
import { getNewReferentFixture } from "./fixtures/referent";
import { ReferentModel, YoungModel } from "../models";
import { config } from "../config";
import { validateUser } from "../passport";
import { JWT_SIGNIN_VERSION } from "../jwt-options";
import { sendTemplate } from "../brevo";
import { YOUNG_ACCOUNTS_CLOSING_DATE, isYoungAccessAllowed, isYoungAccessClosed } from "../young/youngAccessClosure";

const PASSWORD = "SuperSecret1234!";
const WRONG_PASSWORD = "WrongSecret1234!";
const CLOSED = "2000-01-01T00:00:00.000Z";
const NOT_YET_CLOSED = "2999-01-01T00:00:00.000Z";

jest.mock("../brevo", () => ({
  ...jest.requireActual("../brevo"),
  sendEmail: () => Promise.resolve(),
  sendTemplate: jest.fn(() => Promise.resolve()),
  syncContact: () => Promise.resolve(),
  createContact: () => Promise.resolve(),
  updateContact: () => Promise.resolve(),
}));

let previous2FA;
let previousClosedFrom;

const setClosedFrom = (value: string) => {
  (config as any).YOUNG_ACCOUNTS_CLOSED_FROM = value;
};

const createYoung = (fields: Record<string, any> = {}) => createYoungHelper({ ...getNewYoungFixture(), password: PASSWORD, ...fields } as any);

const verify = (model, payload: Record<string, unknown>): Promise<unknown> => new Promise((resolve) => validateUser(model, payload as any, (_error, user) => resolve(user)));
const sessionOf = (account: { _id: unknown }, extra: Record<string, unknown> = {}) => ({
  __v: JWT_SIGNIN_VERSION,
  _id: String(account._id),
  lastLogoutAt: null,
  passwordChangedAt: null,
  ...extra,
});

const opensSession = (res: { headers: Record<string, any> }): boolean => ([] as string[]).concat(res.headers["set-cookie"] ?? []).some((cookie) => cookie.startsWith("jwt_young="));

beforeAll(async () => {
  await dbConnect(__filename.slice(__dirname.length + 1, -3));
  previous2FA = config.ENABLE_2FA;
  previousClosedFrom = config.YOUNG_ACCOUNTS_CLOSED_FROM;
});

afterAll(async () => {
  (config as any).ENABLE_2FA = previous2FA;
  setClosedFrom(previousClosedFrom);
  await dbClose();
});

beforeEach(() => {
  (config as any).ENABLE_2FA = false;
  jest.clearAllMocks();
});

afterEach(async () => {
  setClosedFrom(previousClosedFrom);
  resetAppAuth();
  await clearDatabase();
});

describe("date de fermeture des comptes volontaires", () => {
  it("tombe à minuit heure de Paris le 16 décembre 2026", () => {
    expect(YOUNG_ACCOUNTS_CLOSING_DATE.toLocaleString("fr-FR", { timeZone: "Europe/Paris" })).toBe("16/12/2026 00:00:00");
  });

  it("ferme l'accès à partir de la date configurée, pas avant", () => {
    setClosedFrom(YOUNG_ACCOUNTS_CLOSING_DATE.toISOString());

    expect(isYoungAccessClosed(new Date(YOUNG_ACCOUNTS_CLOSING_DATE.getTime() - 1))).toBe(false);
    expect(isYoungAccessClosed(YOUNG_ACCOUNTS_CLOSING_DATE)).toBe(true);
  });

  it("n'est pas active sous jest tant qu'un test ne la pose pas", () => {
    expect(previousClosedFrom).toBe("");
    expect(isYoungAccessClosed(new Date("2999-01-01"))).toBe(false);
  });

  it("retombe sur la date prévue quand la valeur configurée est illisible", () => {
    setClosedFrom("pas-une-date");

    expect(isYoungAccessClosed(new Date(YOUNG_ACCOUNTS_CLOSING_DATE.getTime() - 1))).toBe(false);
    expect(isYoungAccessClosed(YOUNG_ACCOUNTS_CLOSING_DATE)).toBe(true);
  });

  it("laisse passer la prise de place par un modérateur", () => {
    setClosedFrom(CLOSED);

    expect(isYoungAccessAllowed(null)).toBe(false);
    expect(isYoungAccessAllowed("64f000000000000000000001")).toBe(true);
  });
});

describe("sessions après la fermeture", () => {
  it("garde la session d'un volontaire avant la fermeture", async () => {
    setClosedFrom(NOT_YET_CLOSED);
    const young = await createYoung();

    expect(await verify(YoungModel, sessionOf(young))).toBeTruthy();
  });

  it("refuse la session d'un volontaire ouverte avant la fermeture", async () => {
    const young = await createYoung();
    const payload = sessionOf(young);
    expect(await verify(YoungModel, payload)).toBeTruthy();

    setClosedFrom(CLOSED);

    expect(await verify(YoungModel, payload)).toBe(false);
  });

  it("garde la session d'un modérateur qui prend la place d'un volontaire", async () => {
    setClosedFrom(CLOSED);
    const young = await createYoung();
    const admin = await createReferentHelper(getNewReferentFixture({ role: ROLES.ADMIN }));

    expect(await verify(YoungModel, sessionOf(young, { _impersonateId: String(admin._id) }))).toBeTruthy();
  });

  it("ne touche pas aux sessions des référents", async () => {
    setClosedFrom(CLOSED);
    const admin = await createReferentHelper(getNewReferentFixture({ role: ROLES.ADMIN }));

    expect(await verify(ReferentModel, sessionOf(admin))).toBeTruthy();
  });
});

describe("connexion après la fermeture", () => {
  it("connecte un volontaire avant la fermeture", async () => {
    setClosedFrom(NOT_YET_CLOSED);
    const young = await createYoung();

    const res = await request(getAppHelper()).post("/young/signin").send({ email: young.email, password: PASSWORD });

    expect(res.status).toBe(200);
    expect(opensSession(res)).toBe(true);
  });

  it("refuse le bon mot de passe avec un code dédié, sans ouvrir de session", async () => {
    setClosedFrom(CLOSED);
    const young = await createYoung();

    const res = await request(getAppHelper()).post("/young/signin").send({ email: young.email, password: PASSWORD });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ ok: false, code: "YOUNG_ACCOUNT_CLOSED" });
    expect(opensSession(res)).toBe(false);
  });

  it("ne révèle pas la fermeture à qui ne connaît pas le mot de passe", async () => {
    setClosedFrom(CLOSED);
    const young = await createYoung();

    const res = await request(getAppHelper()).post("/young/signin").send({ email: young.email, password: WRONG_PASSWORD });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("EMAIL_OR_PASSWORD_INVALID");
  });

  it("n'envoie plus de lien de réinitialisation de mot de passe", async () => {
    setClosedFrom(CLOSED);
    const young = await createYoung();

    const res = await request(getAppHelper()).post("/young/forgot_password").send({ email: young.email });

    expect(res.status).toBe(200);
    expect(sendTemplate).not.toHaveBeenCalled();
  });
});
