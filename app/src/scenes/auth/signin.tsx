import { Link } from "react-router-dom";
import queryString from "query-string";
import React, { useState, useEffect } from "react";
import useAuth from "@/services/useAuth";
import { toastr } from "react-redux-toastr";
import { useHistory } from "react-router-dom";
import { formatToActualTime, ERRORS } from "snu-lib";
import RightArrow from "../../assets/icons/RightArrow";
import Error from "../../components/error";
import { capture } from "../../sentry";
import api from "../../services/api";
import DSFRContainer from "@/components/dsfr/layout/DSFRContainer";
import { redirectAfterSignin } from "./utils/redirectAfterSignin";
import { Input, InputPassword, Button } from "@snu/ds/dsfr";
import { Alert } from "@codegouvfr/react-dsfr/Alert";

interface ErrorState {
  text?: string;
  subText?: string;
}

const Signin: React.FC = () => {
  const params = queryString.parse(location.search);
  const { redirect } = params as { redirect?: string };
  const [email, setEmail] = useState<string>("");
  const [password, setPassword] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<ErrorState>({});
  const [isInscriptionOpen, setInscriptionOpen] = useState<boolean>(false);
  const history = useHistory();
  const { login } = useAuth();
  const disabled = !email || !password || loading;

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoading(true);
    try {
      const { user: young, code } = await api.post(`/young/signin`, { email, password });

      if (code === "2FA_REQUIRED") {
        return history.push(`/auth/2fa?email=${encodeURIComponent(email)}`);
      }

      if (!young) {
        return;
      }

      await login(young);

      redirectAfterSignin(history, redirect);
    } catch (e) {
      setPassword("");
      if (e.code === "TOO_MANY_REQUESTS") {
        const date = formatToActualTime(e?.data?.nextLoginAttemptIn);
        setError({
          text: "Vous avez atteint le maximum de tentatives de connexion autorisées.",
          subText: `Votre accès est bloqué jusqu'à ${date !== "-" ? `à ${date}.` : "demain."}. Revenez d'ici quelques minutes.`,
        });
      } else if (e.code === ERRORS.YOUNG_ACCOUNT_CLOSED) {
        setError({
          text: "Les comptes volontaires sont fermés.",
          subText: "Depuis le 16 décembre 2026, il n'est plus possible de se connecter à son espace volontaire.",
        });
      } else if (e.code === ERRORS.PASSWORD_RESET_REQUIRED) {
        setError({
          text: "Votre mot de passe doit être réinitialisé.",
          subText:
            "Par mesure de sécurité, un e-mail contenant le lien de réinitialisation vient de vous être envoyé. Utilisez le plus récent et choisissez un mot de passe différent de l'actuel.",
        });
      } else {
        setError({
          text: "E-mail et/ou mot de passe incorrect(s)",
          subText: "Après plusieurs échecs consécutifs, la connexion est temporairement suspendue. Réessayez dans quelques minutes.",
        });
      }
    }
    setLoading(false);
  };

  useEffect(() => {
    const fetchInscriptionOpen = async () => {
      try {
        const { ok, data, code } = await api.get(`/cohort-session/isInscriptionOpen`);
        if (!ok) {
          capture(Error(code));
          return toastr.error("Oups, une erreur est survenue", code);
        }
        setInscriptionOpen(data);
      } catch (e) {
        setInscriptionOpen(false);
      }
    };
    fetchInscriptionOpen();
  }, []);

  return (
    <DSFRContainer title="Me connecter" className="flex flex-col bg-[#F9F6F2] py-6">
      {error && Object.keys(error).length > 0 && <Error {...error} onClose={() => setError({})} />}
      <div className="mb-4 flex items-center gap-4">
        <RightArrow />
        <div className="text-[21px] font-bold text-[#161616]">Mon espace volontaire</div>
      </div>
      <Alert
        as="h2"
        severity="info"
        className="mb-4"
        title="Fermeture définitive des comptes SNU"
        description={
          <p>
            À compter du{" "}
            <strong>
              <time dateTime="2026-12-15">15 décembre 2026</time>
            </strong>
            , les volontaires ne pourront plus se connecter à leur compte.
          </p>
        }
      />
      <form onSubmit={handleSubmit}>
        <Input
          label="E-mail"
          nativeInputProps={{
            value: email,
            onChange: (e) => setEmail(e.target.value),
          }}
        />
        <InputPassword label="Mot de passe" name="password" value={password} onChange={setPassword} />
        <Link to="/auth/forgot">Mot de passe perdu ?</Link>
        <div className="flex w-full justify-end">
          <Button disabled={disabled} type="submit">
            Connexion
          </Button>
        </div>
      </form>
    </DSFRContainer>
  );
};

export default Signin;
