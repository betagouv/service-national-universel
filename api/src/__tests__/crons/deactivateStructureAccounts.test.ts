/**
 * Fermeture des comptes de structure au 1er décembre 2026, minuit heure de Paris.
 */
import { ROLES, ReferentStatus } from "snu-lib";

import { ReferentModel } from "../../models";
import { handler, STRUCTURE_ACCOUNTS_CLOSING_DATE } from "../../crons/deactivateStructureAccounts";
import { validateUser } from "../../passport";
import { JWT_SIGNIN_VERSION } from "../../jwt-options";
import { dbConnect, dbClose } from "../helpers/db";
import { getNewReferentFixture } from "../fixtures/referent";
import { createReferentHelper } from "../helpers/referent";

jest.mock("../../sentry", () => ({ capture: jest.fn(), captureMessage: jest.fn() }));
jest.mock("../../slack", () => ({ error: jest.fn(), info: jest.fn() }));

const slack = require("../../slack");
const CRONS = require("../../crons");

const BEFORE = new Date(STRUCTURE_ACCOUNTS_CLOSING_DATE.getTime() - 1);
const AFTER = STRUCTURE_ACCOUNTS_CLOSING_DATE;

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

describe("cron deactivateStructureAccounts", () => {
  it("ferme les comptes à minuit heure de Paris le 1er décembre 2026", () => {
    expect(STRUCTURE_ACCOUNTS_CLOSING_DATE.toLocaleString("fr-FR", { timeZone: "Europe/Paris" })).toBe("01/12/2026 00:00:00");
  });

  it("est planifié la seule nuit du 30 novembre, à 23h00 UTC", () => {
    expect(CRONS.find((cron) => cron.name === "deactivateStructureAccounts")?.crontab).toBe("0 23 30 11 *");
  });

  it("ne touche à aucun compte avant la date de fermeture", async () => {
    const responsible = await create({ role: ROLES.RESPONSIBLE });

    await handler(BEFORE);

    expect(await statusOf(responsible)).toBe(ReferentStatus.ACTIVE);
    expect(slack.info).not.toHaveBeenCalled();
  });

  it("désactive les responsables et superviseurs, et eux seuls", async () => {
    const responsible = await create({ role: ROLES.RESPONSIBLE });
    const supervisor = await create({ role: ROLES.SUPERVISOR });
    const viaRoles = await create({ role: ROLES.RESPONSIBLE, roles: [ROLES.RESPONSIBLE] });
    const department = await create({ role: ROLES.REFERENT_DEPARTMENT });
    const region = await create({ role: ROLES.REFERENT_REGION });
    const admin = await create({ role: ROLES.ADMIN });

    await handler(AFTER);

    expect(await statusOf(responsible)).toBe(ReferentStatus.INACTIVE);
    expect(await statusOf(supervisor)).toBe(ReferentStatus.INACTIVE);
    expect(await statusOf(viaRoles)).toBe(ReferentStatus.INACTIVE);
    expect(await statusOf(department)).toBe(ReferentStatus.ACTIVE);
    expect(await statusOf(region)).toBe(ReferentStatus.ACTIVE);
    expect(await statusOf(admin)).toBe(ReferentStatus.ACTIVE);
    expect(slack.info).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("3 compte(s) désactivé(s)") }));
  });

  it("épargne un compte dont le rôle effectif (`roles[]`) n'est plus un rôle de structure", async () => {
    const moved = await create({ role: ROLES.RESPONSIBLE, roles: [ROLES.REFERENT_DEPARTMENT] });

    await handler(AFTER);

    expect(await statusOf(moved)).toBe(ReferentStatus.ACTIVE);
  });

  it("révoque l'invitation en cours d'un compte jamais activé", async () => {
    const invited = await create({ role: ROLES.RESPONSIBLE, invitationToken: "jeton-invitation", invitationExpires: new Date(Date.now() + 86400000) });

    await handler(AFTER);

    const after = await ReferentModel.findById(invited._id);
    expect(after?.status).toBe(ReferentStatus.INACTIVE);
    expect(after?.invitationToken).toBe("");
  });

  it("coupe une session ouverte avant la fermeture", async () => {
    const responsible = await create({ role: ROLES.RESPONSIBLE });
    const payload = { __v: JWT_SIGNIN_VERSION, _id: responsible._id.toString(), lastLogoutAt: null, passwordChangedAt: null };
    const verify = () => new Promise((resolve) => validateUser(ReferentModel, payload as any, (_error, user) => resolve(user)));

    expect(await verify()).toBeTruthy();
    await handler(AFTER);
    expect(await verify()).toBe(false);
  });

  it("peut être relancé : sans bruit quand il n'y a rien à faire, et referme un compte créé depuis", async () => {
    await create({ role: ROLES.RESPONSIBLE });
    await handler(AFTER);
    jest.clearAllMocks();

    await handler(AFTER);
    expect(slack.info).not.toHaveBeenCalled();

    const late = await create({ role: ROLES.RESPONSIBLE });
    await handler(new Date(AFTER.getTime() + 86400000));
    expect(await statusOf(late)).toBe(ReferentStatus.INACTIVE);
  });

  it("trace la désactivation dans l'historique du compte", async () => {
    const responsible = await create({ role: ROLES.RESPONSIBLE });

    await handler(AFTER);

    const patches = await (responsible as any).patches.find({ ref: responsible._id }).lean();
    const patch = patches.find((p) => p.ops.some((op) => op.path === "/status" && op.value === ReferentStatus.INACTIVE));
    expect(patch?.user?.firstName).toBe("Cron deactivateStructureAccounts");
  });
});
