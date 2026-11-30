const path = require("path");
const { initDocument, getMinistres, FONT, FONT_BOLD, FONT_SIZE, LINE_GAP, FILL_COLOR } = require("./utils");
const { config } = require("../../config");
const { logger } = require("../../logger");
const { withPipeStream } = require("../utils");
const { PHASE2_EXCEPTIONAL_VALIDATION, PHASE2_TOTAL_HOURS } = require("snu-lib");

function render(doc, young) {
  const validation = young.phase2ExceptionalValidation;
  const useExceptionalWording = validation?.reason === PHASE2_EXCEPTIONAL_VALIDATION.REASON && validation.hoursDone <= PHASE2_TOTAL_HOURS;
  const d = young.statusPhase2ValidatedAt;
  if (!d) throw new Error("Date de validation de la phase 2 non trouvée");
  const ministresData = getMinistres(d);
  const template = ministresData.template;

  const DATE = d.toLocaleDateString("fr-FR", { year: "numeric", month: "long", day: "numeric" });

  const page = doc.page;

  doc.font(FONT).fontSize(FONT_SIZE).lineGap(LINE_GAP).fillColor(FILL_COLOR);

  if (config.ENVIRONMENT !== "test") {
    doc.image(path.join(config.PDF_TEMPLATES_ROOTDIR, template), 0, 0, { fit: [page.width, page.height], align: "center", valign: "center" });
  }

  doc
    .text(`félicite${ministresData.ministres.length > 1 ? "nt" : ""} `, 150, 280, { continued: true, width: page.width - 300 })
    .font(FONT_BOLD)
    .text(`${young.firstName} ${young.lastName}`, { continued: true })
    .font(FONT)
    .text(`, volontaire à l'édition `, { continued: true })
    .font(FONT_BOLD)
    .text(young.cohort, { continued: true })
    .font(FONT)
    .text(",")
    .text(useExceptionalWording ? "pour la réalisation d’une " : "pour la réalisation de ses ", { continued: true, width: page.width - 300 })
    .font(FONT_BOLD)
    .text(useExceptionalWording ? "mission d’intérêt général" : "84 heures de mission d'intérêt général", { continued: true })
    .font(FONT);

  if (!useExceptionalWording) doc.text(",");

  doc
    .text(useExceptionalWording ? " validant la " : "validant la ", { continued: true })
    .font(FONT_BOLD)
    .text("phase engagement", { continued: true })
    .font(FONT)
    .text(" du Service National Universel.")
    .moveDown()
    .text(`Fait le ${DATE}`);
}

function generateCertifPhase2(outStream, young) {
  const timer = logger.startTimer();
  const doc = initDocument();
  withPipeStream(doc, outStream, () => {
    render(doc, young);
  });
  timer.done({ message: "RENDERING", level: "debug" });
}

module.exports = { generateCertifPhase2 };
