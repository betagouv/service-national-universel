/**
 * Après la fermeture des comptes de référents, un référent régional ou départemental désactivé
 * qui tente de se connecter reçoit un code dédié, que l'écran de connexion traduit en invitation
 * à contacter la personne référente. Le comportement est porté par un feature flag.
 */
import request from "supertest";
import { FeatureFlagName, ROLES, ReferentStatus } from "snu-lib";

import getAppHelper, { resetAppAuth } from "./helpers/app";
import { dbConnect, dbClose, clearDatabase } from "./helpers/db";
import { createReferentHelper } from "./helpers/referent";
import { getNewReferentFixture } from "./fixtures/referent";
import { FeatureFlagModel } from "../models";

const PASSWORD = "SuperSecret1234!";
const WRONG_PASSWORD = "WrongSecret1234!";
const DAY_MS = 86400000;

jest.mock("../brevo", () => ({
  ...jest.requireActual("../brevo"),
  sendEmail: () => Promise.resolve(),
  sendTemplate: jest.fn(() => Promise.resolve()),
  syncContact: () => Promise.resolve(),
  createContact: () => Promise.resolve(),
  updateContact: () => Promise.resolve(),
}));

const createReferent = (fields: Record<string, unknown>) => createReferentHelper(getNewReferentFixture({ password: PASSWORD, ...fields } as any));

const setFlag = (fields: Record<string, unknown>) =>
  FeatureFlagModel.create({ name: FeatureFlagName.REFERENT_CLOSURE_CONTACT_MESSAGE, description: "Message de contact à la fermeture des comptes de référents", ...fields });

const signin = (email: string, password: string = PASSWORD) => request(getAppHelper()).post("/referent/signin").send({ email, password });

beforeAll(async () => {
  await dbConnect(__filename.slice(__dirname.length + 1, -3));
});
afterAll(dbClose);
afterEach(async () => {
  resetAppAuth();
  await clearDatabase();
});

describe("message de contact à la fermeture des comptes de référents", () => {
  it.each([ROLES.REFERENT_REGION, ROLES.REFERENT_DEPARTMENT])("renvoie le code dédié à un %s désactivé quand le flag est actif", async (role) => {
    await setFlag({ enabled: true });
    const referent = await createReferent({ role, status: ReferentStatus.INACTIVE });

    const res = await signin(referent.email as string);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ ok: false, code: "REFERENT_ACCOUNT_CLOSED" });
  });

  it("s'active par la fenêtre de dates du flag, sans `enabled`", async () => {
    await setFlag({ enabled: false, date: { from: new Date(Date.now() - DAY_MS), to: new Date(Date.now() + DAY_MS) } });
    const referent = await createReferent({ role: ROLES.REFERENT_REGION, status: ReferentStatus.INACTIVE });

    const res = await signin(referent.email as string);

    expect(res.body.code).toBe("REFERENT_ACCOUNT_CLOSED");
  });

  it("garde le message habituel avant l'ouverture de la fenêtre", async () => {
    await setFlag({ enabled: false, date: { from: new Date(Date.now() + DAY_MS), to: new Date(Date.now() + 2 * DAY_MS) } });
    const referent = await createReferent({ role: ROLES.REFERENT_REGION, status: ReferentStatus.INACTIVE });

    const res = await signin(referent.email as string);

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("REFERENT_INACTIVE");
  });

  it("garde le message habituel sans flag", async () => {
    const referent = await createReferent({ role: ROLES.REFERENT_DEPARTMENT, status: ReferentStatus.INACTIVE });

    const res = await signin(referent.email as string);

    expect(res.body.code).toBe("REFERENT_INACTIVE");
  });

  it.each([ROLES.RESPONSIBLE, ROLES.SUPERVISOR, ROLES.DSNJ, ROLES.ADMIN])("ne concerne pas un compte %s désactivé", async (role) => {
    await setFlag({ enabled: true });
    const referent = await createReferent({ role, status: ReferentStatus.INACTIVE });

    const res = await signin(referent.email as string);

    expect(res.body.code).toBe("REFERENT_INACTIVE");
  });

  it("ne révèle rien à qui ne connaît pas le mot de passe", async () => {
    await setFlag({ enabled: true });
    const referent = await createReferent({ role: ROLES.REFERENT_REGION, status: ReferentStatus.INACTIVE });

    const res = await signin(referent.email as string, WRONG_PASSWORD);

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("EMAIL_OR_PASSWORD_INVALID");
  });
});
