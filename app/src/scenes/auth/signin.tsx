import React from "react";
import DSFRContainer from "@/components/dsfr/layout/DSFRContainer";
import { Alert } from "@codegouvfr/react-dsfr/Alert";

export default function Signin() {
  return (
    <DSFRContainer title="Mon espace volontaire" className="flex flex-col bg-[#F9F6F2] py-6">
      <Alert
        as="h2"
        severity="info"
        title="Le Service National Universel a pris fin. Votre compte est fermé."
        description={
          <>
            Pour toute question, contactez le SDJES de votre département.
            <br />
            <a href="https://lannuaire.service-public.gouv.fr/navigation/sdjes">Trouver les coordonnées de votre SDJES</a>
            <span className="mt-4 block">Découvrez des missions d’engagement près de chez vous.</span>
            <a className="fr-btn fr-mt-1w" href="https://trouvetamission.gouv.fr/">
              Rendez-vous sur TrouveTaMission.gouv.fr
            </a>
          </>
        }
      />
    </DSFRContainer>
  );
}
