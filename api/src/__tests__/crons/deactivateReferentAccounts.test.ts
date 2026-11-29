/**
 * Fermeture des comptes de référents au 16 décembre 2026, minuit heure de Paris : seuls les
 * modérateurs gardent un accès.
 */
import { ROLES, ReferentStatus, SUB_ROLE_GOD } from "snu-lib";

import { ReferentModel } from "../../models";
import { handler, REFERENT_ACCOUNTS_CLOSING_DATE } from "../../crons/deactivateReferentAccounts";
import { validateUser } from "../../passport";
import { JWT_SIGNIN_VERSION } from "../../jwt-options";
import { dbConnect, dbClose } from "../helpers/db";
import { getNewReferentFixture } from "../fixtures/referent";
import { createReferentHelper } from "../helpers/referent";

jest.mock("../../sentry", () => ({ capture: jest.fn(), captureMessage: jest.fn() }));
jest.mock("../../slack", () => ({ error: jest.fn(), info: jest.fn() }));

const slack = require("../../slack");
const CRONS = require("../../crons");

const BEFORE = new Date(REFERENT_ACCOUNTS_CLOSING_DATE.getTime() - 1);
const AFTER = REFERENT_ACCOUNTS_CLOSING_DATE;

const create = (fields: Record<string, unknown>) => createReferentHelper(getNewReferentFixture({ status: ReferentStatus.ACTIVE, ...fields } as any));
const statusOf = async (referent: { _id: unknown }) => (await ReferentModel.findById(referent._id))?.status;

beforeAll(async () => {
  await dbConnect(__filename.slice(__dirname.length + 1, -3));
});
afterAll(dbClose);
beforeEach(async () => {
  await ReferentModel.deleteMany();
  jest.clearAllMocks();
});

describe("cron deactivateReferentAccounts", () => {
  it("ferme les comptes à minuit heure de Paris le 16 décembre 2026", () => {
    expect(REFERENT_ACCOUNTS_CLOSING_DATE.toLocaleString("fr-FR", { timeZone: "Europe/Paris" })).toBe("16/12/2026 00:00:00");
  });

  it("est planifié la seule nuit du 15 décembre, à 23h00 UTC", () => {
    expect(CRONS.find((cron) => cron.name === "deactivateReferentAccounts")?.crontab).toBe("0 23 15 12 *");
  });

  it("ne touche à aucun compte avant la date de fermeture", async () => {
    const department = await create({ role: ROLES.REFERENT_DEPARTMENT });

    await handler(BEFORE);

    expect(await statusOf(department)).toBe(ReferentStatus.ACTIVE);
    expect(slack.info).not.toHaveBeenCalled();
  });

  it("désactive tous les comptes qui ne sont pas modérateurs", async () => {
    const targeted = await Promise.all(
      [ROLES.REFERENT_DEPARTMENT, ROLES.REFERENT_REGION, ROLES.DSNJ, ROLES.INJEP, ROLES.RESPONSIBLE, ROLES.SUPERVISOR, ROLES.HEAD_CENTER].map((role) => create({ role })),
    );

    await handler(AFTER);

    for (const referent of targeted) {
      expect(await statusOf(referent)).toBe(ReferentStatus.INACTIVE);
    }
    expect(slack.info).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining(`${targeted.length} compte(s) désactivé(s)`) }));
  });

  it("épargne les modérateurs, super-administrateurs compris", async () => {
    const admin = await create({ role: ROLES.ADMIN });
    const god = await create({ role: ROLES.ADMIN, subRole: SUB_ROLE_GOD });
    const adminViaRoles = await create({ role: ROLES.REFERENT_DEPARTMENT, roles: [ROLES.ADMIN] });

    await handler(AFTER);

    expect(await statusOf(admin)).toBe(ReferentStatus.ACTIVE);
    expect(await statusOf(god)).toBe(ReferentStatus.ACTIVE);
    expect(await statusOf(adminViaRoles)).toBe(ReferentStatus.ACTIVE);
    expect(slack.info).not.toHaveBeenCalled();
  });

  it("désactive un compte dont le rôle effectif (`roles[]`) n'est plus modérateur", async () => {
    const formerAdmin = await create({ role: ROLES.ADMIN, roles: [ROLES.REFERENT_REGION] });

    await handler(AFTER);

    expect(await statusOf(formerAdmin)).toBe(ReferentStatus.INACTIVE);
  });

  it("coupe une session ouverte avant la fermeture, et laisse celle d'un modérateur", async () => {
    const region = await create({ role: ROLES.REFERENT_REGION });
    const admin = await create({ role: ROLES.ADMIN });
    const verify = (referent: { _id: unknown }) =>
      new Promise((resolve) =>
        validateUser(ReferentModel, { __v: JWT_SIGNIN_VERSION, _id: String(referent._id), lastLogoutAt: null, passwordChangedAt: null } as any, (_error, user) => resolve(user)),
      );

    expect(await verify(region)).toBeTruthy();
    await handler(AFTER);

    expect(await verify(region)).toBe(false);
    expect(await verify(admin)).toBeTruthy();
  });

  it("trace la désactivation dans l'historique du compte", async () => {
    const department = await create({ role: ROLES.REFERENT_DEPARTMENT });

    await handler(AFTER);

    const patches = await (department as any).patches.find({ ref: department._id }).lean();
    const patch = patches.find((p) => p.ops.some((op) => op.path === "/status" && op.value === ReferentStatus.INACTIVE));
    expect(patch?.user?.firstName).toBe("Cron deactivateReferentAccounts");
  });
});
