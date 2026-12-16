import React, { useState } from "react";
import { Formik, Field, Form } from "formik";
import { Link, Redirect, useHistory } from "react-router-dom";
import { useDispatch, useSelector } from "react-redux";
import { toastr } from "react-redux-toastr";
import queryString from "query-string";
import { maintenance } from "../../config";
import { setUser } from "../../redux/auth/actions";
import api from "../../services/api";
import Header from "./components/header";
import PasswordEye from "../../components/PasswordEye";
import { GoTools } from "react-icons/go";
import { formatToActualTime, ERRORS, isInternalRedirectUrl, translate } from "snu-lib";
import { redirectAfterSignin } from "./utils/redirectAfterSignin";
import { startReactDsfr } from "@codegouvfr/react-dsfr/spa";
import { Alert } from "@codegouvfr/react-dsfr/Alert";
import useDocumentCss from "../../hooks/useDocumentCss";

export default function Signin() {
  useDocumentCss(["/dsfr/utility/icons/icons.min.css", "/dsfr/dsfr.min.css"]);
  startReactDsfr({ defaultColorScheme: "light", Link });

  const history = useHistory();
  const dispatch = useDispatch();

  const user = useSelector((state) => state.Auth.user);
  const [userIsValid, setUserIsValid] = useState(true);
  const [isReferentInactive, setIsReferentInactive] = useState(false);
  const [isReferentAccountClosed, setIsReferentAccountClosed] = useState(false);
  const [isStructureAccountClosed, setIsStructureAccountClosed] = useState(false);
  const [isAccessRestricted, setIsAccessRestricted] = useState(false);
  const [isPasswordResetRequired, setIsPasswordResetRequired] = useState(false);

  const [tooManyRequests, setTooManyRequests] = useState({ status: false, date: null });

  const { redirect, unauthorized } = queryString.parse(location.search);

  if (user) return <Redirect to={isInternalRedirectUrl(redirect) ? redirect : "/"} />;
  if (unauthorized === "1") toastr.error("Votre session a expiré", "Merci de vous reconnecter.", { timeOut: 10000 });

  return (
    <div className="flex min-h-screen flex-1 flex-col">
      <Header />
      <div className="flex flex-1 justify-center">
        <div className="hidden min-h-[400px] flex-[1] bg-[url('./assets/computer.jpeg')] bg-cover bg-center bg-no-repeat md:block" />
        <div className="flex flex-1 flex-col justify-center bg-gray-50 p-8" style={{ color: "rgba(58, 58, 58, 0)" }}>
          <div className="lg:px-16">
            <h1 className="mb-4 text-xl font-bold text-brand-black md:text-3xl">Espace Administrateur</h1>
            <h2 className="mb-8 text-base font-normal text-brand-grey">
              Plateforme à destination des modérateurs, des référents, des chefs de centre, des responsable de structure, des transporteurs et des superviseurs
            </h2>
            <Alert
              severity="info"
              className="mb-6 text-brand-black"
              title="Le Service National Universel a pris fin. Votre compte est fermé."
              description={
                <>
                  Pour toute question, contactez le SDJES de votre département.
                  <br />
                  <a href="https://lannuaire.service-public.gouv.fr/navigation/sdjes">Trouver les coordonnées de votre SDJES</a>
                  <br />
                  <a className="fr-btn fr-mt-2w" href="https://www.jeveuxaider.gouv.fr/inscription/responsable">
                    Proposer une mission sur JeVeuxAider
                  </a>
                </>
              }
            />

            {maintenance && !localStorage?.getItem("override_maintenance") ? (
              <div className="m-4 flex items-center">
                <div className="rounded-lg bg-yellow-50 p-3 shadow-sm ">
                  <div className="flex items-center space-x-2 ">
                    <GoTools className="text-base text-yellow-600" />
                    <h5 className="text-base text-yellow-600">MAINTENANCE</h5>
                  </div>
                  <div className="pt-2  text-sm text-yellow-900">
                    Le site est actuellement en maintenance suite à un problème technique sur la plateforme. Nous faisons notre possible pour rétablir la situation.
                  </div>
                </div>
              </div>
            ) : (
              <Formik
                initialValues={{ email: "", password: "" }}
                onSubmit={async ({ email, password }, actions) => {
                  try {
                    setIsReferentInactive(false);
                    setIsReferentAccountClosed(false);
                    setIsStructureAccountClosed(false);
                    setIsAccessRestricted(false);
                    setIsPasswordResetRequired(false);
                    const { user, code, redirect: signinRedirect } = await api.post(`/referent/signin`, { email, password });
                    if (code === "2FA_REQUIRED") {
                      return history.push(`/auth/2fa?email=${encodeURIComponent(email)}`);
                    } else if (code === "VERIFICATION_REQUIRED") {
                      return history.push(signinRedirect);
                    }
                    if (user) {
                      dispatch(setUser(user));
                      return redirectAfterSignin(history, redirect);
                    }
                  } catch (e) {
                    actions.setFieldValue("password", "");
                    console.log("ERROR", e);
                    if (e && ["EMAIL_OR_PASSWORD_INVALID", "USER_NOT_EXISTS", "EMAIL_AND_PASSWORD_REQUIRED"].includes(e.code)) {
                      return setUserIsValid(false);
                    }
                    if (e.code === ERRORS.REFERENT_INACTIVE) {
                      setIsReferentInactive(true);
                    }
                    if (e.code === ERRORS.REFERENT_ACCOUNT_CLOSED) {
                      return setIsReferentAccountClosed(true);
                    }
                    if (e.code === ERRORS.STRUCTURE_ACCOUNT_CLOSED) {
                      return setIsStructureAccountClosed(true);
                    }
                    if (e.code === ERRORS.ADMIN_ACCESS_RESTRICTED) {
                      setIsAccessRestricted(true);
                    }
                    if (e.code === ERRORS.PASSWORD_RESET_REQUIRED) {
                      return setIsPasswordResetRequired(true);
                    }
                    if (e.code === "TOO_MANY_REQUESTS") {
                      setTooManyRequests({ status: true, date: formatToActualTime(e?.data?.nextLoginAttemptIn) });
                    }
                    toastr.error("Erreur détectée");
                  } finally {
                    actions.setSubmitting(false);
                  }
                }}>
                {({ values, isSubmitting, handleChange }) => {
                  return (
                    <Form className="mb-6 flex flex-col items-start gap-4">
                      {!userIsValid && (
                        <div className="block w-full rounded border border-red-400 bg-red-50 py-2.5 px-4 text-sm text-red-500">
                          E-mail et/ou mot de passe incorrect(s). Après plusieurs échecs consécutifs, la connexion est temporairement suspendue : réessayez dans quelques minutes.
                        </div>
                      )}
                      {isReferentInactive && (
                        <div className="block w-full rounded border border-red-400 bg-red-50 py-2.5 px-4 text-sm text-red-500">Votre compte a été désactivé</div>
                      )}
                      {isReferentAccountClosed && (
                        <div className="block w-full rounded border border-red-400 bg-red-50 py-2.5 px-4 text-sm text-red-500">
                          Les comptes des référents régionaux et départementaux sont fermés depuis le 16 décembre 2026. En cas de problème, contactez Farida Gillot.
                        </div>
                      )}
                      {isStructureAccountClosed && (
                        <div className="block w-full space-y-2 rounded border border-red-400 bg-red-50 py-2.5 px-4 text-sm text-red-500">
                          <p className="font-bold">Votre compte SNU n’est plus accessible.</p>
                          <p>Conformément aux communications qui vous ont été adressées, le dispositif SNU est éteint.</p>
                          <p>
                            Depuis le 30 novembre 2026, il n'est désormais plus possible de consulter ou de gérer les missions d'intérêt général, les dossiers des volontaires ou
                            les documents sur la plateforme.
                          </p>
                          <p>Merci pour votre mobilisation et votre engagement auprès des jeunes volontaires.</p>
                          <p>
                            Pour découvrir d’autres modalités de recrutement de bénévoles, rendez-vous sur{" "}
                            <a href="https://www.jeveuxaider.gouv.fr/" target="_blank" rel="noreferrer" className="underline">
                              JeVeuxAider.gouv.fr
                            </a>
                            , le site public de la réserve civique.
                          </p>
                        </div>
                      )}
                      {isAccessRestricted && (
                        <div className="block w-full rounded border border-red-400 bg-red-50 py-2.5 px-4 text-sm text-red-500">
                          L'accès à la plateforme est temporairement restreint.
                        </div>
                      )}
                      {isPasswordResetRequired && (
                        <div className="block w-full rounded border border-blue-400 bg-blue-50 py-2.5 px-4 text-sm text-blue-700">{translate(ERRORS.PASSWORD_RESET_REQUIRED)}</div>
                      )}
                      {tooManyRequests?.status && (
                        <div className="block w-full rounded border border-red-400 bg-red-50 py-2.5 px-4 text-sm text-red-500">
                          Vous avez atteint le maximum de tentatives de connexion autorisées. Votre accès est bloqué jusqu'à{" "}
                          {tooManyRequests.date !== "-" ? `à ${tooManyRequests.date}.` : "demain."}. Revenez d'ici quelques minutes.
                        </div>
                      )}

                      <div className="self-stretch">
                        <label htmlFor="email" className="mb-2 inline-block text-xs font-medium uppercase text-brand-grey">
                          E-mail
                        </label>
                        <Field
                          autoComplete="username"
                          className="block w-full rounded border border-brand-lightGrey bg-white py-2.5 px-4 text-sm text-brand-black/80 outline-0 transition-colors placeholder:text-brand-black/25 focus:border-brand-grey"
                          name="email"
                          type="email"
                          id="email"
                          placeholder="Adresse e-mail"
                          value={values.email}
                          onChange={handleChange}
                        />
                      </div>
                      <div className="self-stretch">
                        <label htmlFor="password" className="mb-2 inline-block text-xs font-medium uppercase text-brand-grey">
                          Mot de passe
                        </label>
                        <PasswordEye autoComplete="current-password" value={values.password} onChange={handleChange} showError={false} />
                      </div>
                      <Link to="/auth/forgot" className="text-sm text-[#2563EB] transition-colors hover:text-brand-darkPurple hover:underline">
                        Mot de passe perdu ?
                      </Link>
                      <div className="w-full flex justify-end">
                        <button
                          disabled={isSubmitting}
                          type="submit"
                          className="block cursor-pointer !rounded-xl border-0 bg-[#2563EB] py-3 px-4 mt-2 text-base font-medium text-white transition-colors">
                          Se connecter
                        </button>
                      </div>
                    </Form>
                  );
                }}
              </Formik>
            )}
          </div>
          <div className="flex flex-col gap-3 border-t border-gray-200 pt-4">
            <p className="text-center text-sm text-brand-grey ">
              Vous avez besoin d&apos;aide ?{" "}
              <Link
                rel="noreferrer"
                to={`/public-besoin-d-aide?from=${window.location.pathname}`}
                className="text-snu-purple-200 transition-colors hover:text-snu-purple-600 hover:underline"
                target="_blank">
                Cliquez ici
              </Link>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
