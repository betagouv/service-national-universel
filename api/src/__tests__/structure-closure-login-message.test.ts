/**
 * Fermeture des comptes de structure (SNU-169) : un responsable ou un superviseur de structure
 * désactivé qui tente de se connecter reçoit un code dédié, que l'écran de connexion traduit en
 * message de fin du SNU.
 */
import request from "supertest";
import { ROLES, ReferentStatus } from "snu-lib";

import getAppHelper, { resetAppAuth } from "./helpers/app";
import { dbConnect, dbClose, clearDatabase } from "./helpers/db";
import { createReferentHelper } from "./helpers/referent";
import { getNewReferentFixture } from "./fixtures/referent";

const PASSWORD = "SuperSecret1234!";
const WRONG_PASSWORD = "WrongSecret1234!";

jest.mock("../brevo", () => ({
  ...jest.requireActual("../brevo"),
  sendEmail: () => Promise.resolve(),
  sendTemplate: jest.fn(() => Promise.resolve()),
  syncContact: () => Promise.resolve(),
  createContact: () => Promise.resolve(),
  updateContact: () => Promise.resolve(),
}));

const createReferent = (fields: Record<string, unknown>) => createReferentHelper(getNewReferentFixture({ password: PASSWORD, ...fields } as any));

const signin = (email: string, password: string = PASSWORD) => request(getAppHelper()).post("/referent/signin").send({ email, password });

beforeAll(async () => {
  await dbConnect(__filename.slice(__dirname.length + 1, -3));
});
afterAll(dbClose);
afterEach(async () => {
  resetAppAuth();
  await clearDatabase();
});

describe("message de fermeture des comptes de structure", () => {
  it.each([ROLES.RESPONSIBLE, ROLES.SUPERVISOR])("renvoie le code dédié à un %s désactivé", async (role) => {
    const referent = await createReferent({ role, status: ReferentStatus.INACTIVE });

    const res = await signin(referent.email as string);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ ok: false, code: "STRUCTURE_ACCOUNT_CLOSED" });
  });

  it("juge sur les rôles effectifs (`roles[]`)", async () => {
    const referent = await createReferent({ role: ROLES.ADMIN, roles: [ROLES.SUPERVISOR], status: ReferentStatus.INACTIVE });

    const res = await signin(referent.email as string);

    expect(res.body.code).toBe("STRUCTURE_ACCOUNT_CLOSED");
  });

  it.each([ROLES.DSNJ, ROLES.ADMIN, ROLES.HEAD_CENTER])("ne concerne pas un compte %s désactivé", async (role) => {
    const referent = await createReferent({ role, status: ReferentStatus.INACTIVE });

    const res = await signin(referent.email as string);

    expect(res.body.code).toBe("REFERENT_INACTIVE");
  });

  it("ne révèle rien à qui ne connaît pas le mot de passe", async () => {
    const referent = await createReferent({ role: ROLES.RESPONSIBLE, status: ReferentStatus.INACTIVE });

    const res = await signin(referent.email as string, WRONG_PASSWORD);

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("EMAIL_OR_PASSWORD_INVALID");
  });
});
