export default function ClosureBanner() {
  return (
    <section aria-label="Information sur la fermeture de la plateforme SNU" className="border border-gray-200 bg-white p-4 flex items-center justify-center print:hidden">
      <div className="text-sm text-blue-800 font-bold px-4 md:px-32 text-center">
        <p>Les espaces SNU ne sont plus accessibles.</p>
        <p>Pour toute question, contactez le SDJES de votre département.</p>
        <a href="https://lannuaire.service-public.gouv.fr/navigation/sdjes" target="_blank" rel="noreferrer" className="underline">
          Trouver les coordonnées de votre SDJES
        </a>
      </div>
    </section>
  );
}
