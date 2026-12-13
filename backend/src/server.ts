import {
  applyRateCents,
  assertMoneyCents,
  assertPrismaIntCents,
  parseReaisInput,
  parsePrismaCentsText,
  percentToBasisPoints,
  sumCents,
} from "./lib/money";
import { copyPaymentSchedule } from "./lib/payment-schedule";
import {
  loadFrozenContractSigningDocument,
  materializeContractSigningSnapshot,
  resolveContractSigningDocument,
} from "./lib/contract-signing-document";
import {
  collectUnresolvedContractPlaceholders,
  renderContractTemplateClauses,
} from "./lib/contract-template-renderer";
import { allocateProLabore } from "./lib/pro-labore-money";
import {
  AmbiguousMoneyError,
  canonicalCentsOrLegacy,
  formatCanonicalCents,
  legacyReaisFromCents,
  normalizeFinancialPlanMoney,
  proposalItemMoneyFromLegacyReais,
  proposalItemMoneyFromCents,
  proposalToContractMoney,
  proposalToProtocolMoney,
  reaisInputToCents,
  requireCanonicalCents,
  requirePositiveOperationalCents,
  resolveOperationalMoney,
  resolvePaidAmountCents,
  resolveReceiptPaidAmountCents,
  sumOperationalMoney,
  validateProposalItemCents,
} from "./lib/canonical-money";
import "dotenv/config";
import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import {
  PrismaClient,
  ProposalPaymentScheduleType,
} from "@prisma/client";
import multer from "multer";
import path from "path";
import fs from "fs";
import nodemailer from "nodemailer";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { pdfSignerInfo, signPdfBuffer } from "./services/pdfSign";
import crypto from "crypto";
import { registerPartnerRoutes } from "./modules/partners/partners.routes";
import { registerCatalogRoutes } from "./modules/catalog/catalog.routes";
import { registerStandaloneProposalRoutes } from "./modules/standalone-proposals/standalone-proposals.routes";
import { blockStandaloneProposalStaticAccess } from "./modules/standalone-proposals/standalone-upload-guard";
import { registerFieldScheduleRoutes } from "./modules/field-schedule/field-schedule.routes";
import { processDemandAlerts, registerDemandRoutes } from "./modules/demands/demands.routes";
import { normalizeWhatsAppPhone, sendWhatsAppDocument, sendWhatsAppImage, sendWhatsAppText } from "./services/whatsappService";
import { CardSpec, tryRenderCardPng } from "./services/whatsappCard";
import { restrictSecretaryAccess, secretaryMayUseRoute } from "./modules/secretary/secretary.routes";
import { registerPartnerReferralRoutes } from "./modules/partners/partner-referrals.routes";
import { registerPartnerCommissionRoutes } from "./modules/partners/partner-commissions.routes";
import { releasePartnerCommissionForEntryPayment } from "./modules/partners/partner-commission.service";
import { createContractTemplateRouter } from "./routes/contractTemplates";
import { createClauseLibraryRouter } from "./routes/clauseLibrary";
import { createContractDraftRouter } from "./routes/contractDrafts";
import {
  createContractRevisionWorkflowRouter,
  ensureApprovedContractRevision,
} from "./routes/contractRevisionWorkflow";


import {
  createBbPixCharge,
  createBbPixDueCharge,
  getBbPixCharge,
  getBbPixDueCharge,
  updateBbPixDueChargeDueDate,
  removeBbPixDueCharge,
  checkBbPixConnection,
} from "./services/bbPixService";

type UserRole = "CLIENTE" | "ATENDENTE" | "GERENTE" | "PROGRAMADOR" | "SECRETARIA";

const prisma = new PrismaClient();

const app = express();

const allowedOrigins = [
  process.env.FRONTEND_URL,
  "https://sis.amazonikaengenharia.com.br",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
].filter(Boolean) as string[];

app.use(
  cors({
    origin: (origin, callback) => {
      // Requisições sem Origin (curl, serviços internos etc.)
      if (!origin) {
        return callback(null, true);
      }

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      return callback(
        new Error(`Origem não permitida pelo CORS: ${origin}`)
      );
    },
    credentials: true,
  })
);

app.use(express.json({ limit: "10mb" }));

app.use(
  (
    error: any,
    _req: Request,
    res: Response,
    next: NextFunction
  ) => {
    if (
      error instanceof SyntaxError &&
      "body" in error
    ) {
      return res.status(400).json({
        message: "JSON inválido na requisição.",
      });
    }

    return next(error);
  }
);
// Perfil Secretária: o token só alcança as rotas de lançamento.
// JWT_SECRET é lido na hora da requisição (declarado mais abaixo).
app.use(restrictSecretaryAccess(() => JWT_SECRET));

app.use("/email", express.static(path.join(process.cwd(), "public", "email")));

const uploadsDir = path.resolve(process.cwd(), "uploads", "documents");

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

blockStandaloneProposalStaticAccess(app);
app.use("/uploads", express.static(path.resolve(process.cwd(), "uploads")));

const storage = multer.diskStorage({
  destination: (_req, _file, callback) => {
    callback(null, uploadsDir);
  },
  filename: (_req, file, callback) => {
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const safeOriginal = file.originalname.replace(/[^\w.\-]+/g, "_");
    callback(null, `${unique}-${safeOriginal}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 25 * 1024 * 1024,
  },
});


// ======================================================
// COMPROVANTES PRIVADOS — CUSTOS DOS SÓCIOS/GERENTES
// ======================================================
//
// Diferentemente de /uploads, este diretório NÃO é
// publicado por express.static. O acesso ao comprovante
// deve ocorrer exclusivamente por rota autenticada.
//
const managerExpenseReceiptsDir = path.resolve(
  process.cwd(),
  "private-storage",
  "manager-expenses"
);

if (!fs.existsSync(managerExpenseReceiptsDir)) {
  fs.mkdirSync(managerExpenseReceiptsDir, {
    recursive: true,
    mode: 0o750,
  });
}

const managerExpenseStorage = multer.diskStorage({
  destination: (_req, _file, callback) => {
    callback(null, managerExpenseReceiptsDir);
  },

  filename: (_req, file, callback) => {
    const extensionByMime: Record<string, string> = {
      "application/pdf": ".pdf",
      "image/jpeg": ".jpg",
      "image/png": ".png",
    };

    const extension =
      extensionByMime[file.mimetype] || "";

    const storedName =
      `${Date.now()}-${crypto.randomBytes(16).toString("hex")}${extension}`;

    callback(null, storedName);
  },
});

const managerExpenseUpload = multer({
  storage: managerExpenseStorage,

  limits: {
    // Comprovante financeiro: limite deliberadamente
    // inferior ao upload documental geral do sistema.
    fileSize: 10 * 1024 * 1024,
    files: 1,
  },

  fileFilter: (_req, file, callback) => {
    const allowedMimeTypes = new Set([
      "application/pdf",
      "image/jpeg",
      "image/png",
    ]);

    if (!allowedMimeTypes.has(file.mimetype)) {
      return callback(
        new Error(
          "Formato de comprovante inválido. Envie PDF, JPG ou PNG."
        )
      );
    }

    callback(null, true);
  },
});


function managerExpenseReceiptUpload(
  req: Request,
  res: Response,
  next: any
) {
  managerExpenseUpload.single("file")(
    req,
    res,
    (error: any) => {
      if (!error) {
        return next();
      }

      if (error instanceof multer.MulterError) {
        if (error.code === "LIMIT_FILE_SIZE") {
          return res.status(413).json({
            message:
              "O comprovante excede o limite máximo de 10 MB.",
          });
        }

        if (
          error.code === "LIMIT_FILE_COUNT" ||
          error.code === "LIMIT_UNEXPECTED_FILE"
        ) {
          return res.status(400).json({
            message:
              "Envie apenas um comprovante no campo file.",
          });
        }

        return res.status(400).json({
          message:
            `Erro no upload do comprovante: ${error.message}`,
        });
      }

      if (
        error instanceof Error &&
        error.message ===
          "Formato de comprovante inválido. Envie PDF, JPG ou PNG."
      ) {
        return res.status(400).json({
          message: error.message,
        });
      }

      console.error(
        "Erro no upload de comprovante de custo de gerente:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao processar o comprovante.",
      });
    }
  );
}

const PORT = Number(process.env.PORT || 3333);
const JWT_SECRET = process.env.JWT_SECRET || "amazonika-local-dev-secret";

type AuthRequest = Request & {
  user?: {
    id: number;
    name: string;
    email: string;
    role: UserRole;
  };
};

function generateBillingChargeReissueTxid(chargeId: number) {
  return `AMZR${String(chargeId).padStart(8, "0")}${crypto
    .randomBytes(16)
    .toString("hex")
    .toUpperCase()}`
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 35);
}

function generateBillingChargeTxid(chargeId: number) {
  return `AMZ${String(chargeId).padStart(8, "0")}${crypto
    .randomBytes(12)
    .toString("hex")
    .toUpperCase()}`.slice(0, 35);
}

function getBbProviderEnv() {
  return String(process.env.BB_ENV || "sandbox").toLowerCase();
}

function getChargePublicUrl(
  charge:
    | number
    | {
        id: number;
        publicToken?: string | null;
      }
) {
  const publicBaseUrl = getBillingPublicBaseUrl();

  const publicIdentifier =
    typeof charge === "number"
      ? String(charge)
      : charge.publicToken || String(charge.id);

  return `${publicBaseUrl}/cobranca/${publicIdentifier}`;
}

/*
 * Link curto da cobrança para WhatsApp: /p/<12 primeiros caracteres do token>.
 * O token tem 64 caracteres aleatórios; 12 hex (48 bits) bastam para não
 * ser adivinhado e cabem bem na mensagem.
 */
const SHORT_CHARGE_CODE_LENGTH = 12;

function getChargeShortUrl(charge: { id: number; publicToken?: string | null }) {
  const token = charge.publicToken || "";

  if (token.length < 32) return getChargePublicUrl(charge);

  return `${getBillingPublicBaseUrl()}/p/${token.slice(0, SHORT_CHARGE_CODE_LENGTH)}`;
}

/** Troca o código curto pelo token completo (só se for único). */
async function expandShortChargeToken(identifier: string) {
  if (!new RegExp(`^[0-9a-f]{${SHORT_CHARGE_CODE_LENGTH}}$`, "i").test(identifier)) return identifier;

  const matches = await prisma.billingCharge.findMany({
    where: { publicToken: { startsWith: identifier.toLowerCase() } },
    select: { publicToken: true },
    take: 2,
  });

  return matches.length === 1 && matches[0].publicToken ? matches[0].publicToken : identifier;
}

function safeJson(value: unknown) {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function addDays(date: Date, days: number) {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

/*
 * Vencimentos são datas sem hora, gravadas à meia-noite UTC.
 * Formatar em America/Belem mostraria o dia anterior.
 */
function formatDueDateBR(value?: string | Date | null) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "UTC",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
}

function formatDateOnly(date: Date) {
  return date.toISOString().slice(0, 10);
}



function getBillingPublicBaseUrl() {
  return (
    process.env.PUBLIC_APP_URL ||
    process.env.FRONTEND_URL ||
    "http://localhost:5173"
  );
}

function generateFakePixCopyPaste(chargeId: number, amount: number) {
  return `00020126580014br.gov.bcb.pix0136SIS-AMAZONIKA-CHARGE-${chargeId}520400005303986540${amount}5802BR5925AMAZONIKA ENGENHARIA6006MACAPA62070503***6304TEST`;
}

function generateFakeLinhaDigitavel(chargeId: number) {
  const base = String(chargeId).padStart(10, "0");
  return `00190.00009 ${base}.000001 00000.000000 1 00000000000000`;
}

async function getEffectiveContractPaymentDueDate(
  scheduleId: number
) {
  const schedule =
    await prisma.contractPaymentSchedule.findUnique({
      where: {
        id: scheduleId,
      },
      include: {
        dueDateExtensions: {
          where: {
            status: "ATIVA",
          },
          orderBy: {
            createdAt: "desc",
          },
          take: 1,
        },
      },
    });

  if (!schedule) {
    throw new Error(
      "Etapa do cronograma financeiro do contrato não encontrada."
    );
  }

  const activeExtension =
    schedule.dueDateExtensions[0] || null;

  return {
    schedule,
    originalDueDate:
      schedule.dueDate,

    effectiveDueDate:
      activeExtension?.newDueDate ||
      schedule.dueDate,

    activeExtension,
  };
}


async function createProposalHistory(data: {
  protocolId: number;
  proposalId?: number | null;
  eventType: string;
  title: string;
  description?: string | null;
  recipient?: string | null;
  senderName?: string | null;
  senderEmail?: string | null;
  metadata?: any;
  createdById?: number | null;
}) {
  return prisma.proposalHistory.create({
    data: {
      protocolId: data.protocolId,
      proposalId: data.proposalId || null,
      eventType: data.eventType,
      title: data.title,
      description: data.description || null,
      recipient: data.recipient || null,
      senderName: data.senderName || null,
      senderEmail: data.senderEmail || null,
      metadata: data.metadata ? JSON.stringify(data.metadata) : null,
      createdById: data.createdById || null,
    },
  });
}

function formatDateLongBR(value?: Date | string | null) {
  if (!value) return "-";

  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Belem",
    weekday: "long",
    day: "2-digit",
    month: "long",
    year: "numeric",
  }).format(new Date(value));
}

function formatTimeBR(value?: Date | string | null) {
  if (!value) return "-";

  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Belem",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function escapeHtml(value?: string | null) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function getPublicEmailAssetUrl(filename: string) {
  const frontendUrl = process.env.FRONTEND_URL || "";
  const backendUrl = process.env.BACKEND_PUBLIC_URL || "";

  const baseUrl = backendUrl || frontendUrl;

  if (!baseUrl) return "";

  return `${baseUrl.replace(/\/$/, "")}/email/${filename}`;
}

function buildEmailLayout(
  content: string,
  options?: {
    eyebrow?: string;
    title?: string;
    subtitle?: string;
  }
) {
  const titleBlock =
    options?.title
      ? `
        <tr>
          <td
            style="
              padding:
                30px
                42px
                6px;
              background:#ffffff;
            "
          >
            ${
              options.eyebrow
                ? `
                  <div
                    style="
                      margin:0 0 7px;
                      color:#176249;
                      font-size:11px;
                      line-height:1.3;
                      font-weight:800;
                      letter-spacing:.15em;
                      text-transform:uppercase;
                    "
                  >
                    ${escapeHtml(
                      options.eyebrow
                    )}
                  </div>
                `
                : ""
            }

            <div
              style="
                margin:0;
                color:#17231f;
                font-size:29px;
                line-height:1.16;
                font-weight:800;
                letter-spacing:-.025em;
              "
            >
              ${escapeHtml(
                options.title
              )}
            </div>

            ${
              options.subtitle
                ? `
                  <div
                    style="
                      margin-top:8px;
                      color:#64736c;
                      font-size:14px;
                      line-height:1.5;
                    "
                  >
                    ${escapeHtml(
                      options.subtitle
                    )}
                  </div>
                `
                : ""
            }
          </td>
        </tr>
      `
      : "";

  return `
    <div style="margin:0;padding:0;background:#f4f7f5;font-family:Arial,Helvetica,sans-serif;color:#10231b;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f7f5;padding:24px 0;">
        <tr>
          <td align="center">
            <table role="presentation" width="760" cellspacing="0" cellpadding="0" style="width:760px;max-width:96%;background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid #dbe7e1;">
              <tr>
                <td>
                  <img src="cid:amazonika-header" alt="AMAZONIKA Engenharia & Meio Ambiente" style="display:block;width:100%;max-width:760px;height:auto !important;border:0;object-fit:contain;" />
                </td>
              </tr>

              ${titleBlock}

              <tr>
                <td style="padding:34px 42px;">
                  ${content}
                </td>
              </tr>

              <tr>
                <td>
                  <img src="cid:amazonika-footer" alt="AMAZONIKA Engenharia & Meio Ambiente" style="display:block;width:100%;max-width:760px;height:auto !important;border:0;object-fit:contain;" />
                </td>
              </tr>
            </table>
          </td>
        </tr>
      </table>
    </div>
  `;
}

function buildInfoCard(label: string, value: string, color = "#14543f") {
  return `
    <tr>
      <td style="padding:12px 0;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #cfe0d7;border-radius:14px;">
          <tr>
            <td width="92" align="center" style="width:92px;background:${color};color:#ffffff;border-radius:14px 0 0 14px;font-size:28px;font-weight:bold;">
              •
            </td>
            <td style="padding:16px 18px;">
              <div style="font-size:15px;font-weight:800;color:${color};margin-bottom:4px;">${label}</div>
              <div style="font-size:16px;color:#10231b;">${value || "-"}</div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  `;
}

function buildClientAppointmentEmail(params: {
  protocolNumber: string;
  clientName: string;
  serviceName: string;
  managerName: string;
  date: string;
  time: string;
  endTime: string;
  meetingType: string;
  locationOrLink: string;
  company: CompanySettings;
}) {
  const companyAddressLine = [
    params.company.companyAddress,
    params.company.companyCity,
    params.company.companyState,
    params.company.companyZipCode
      ? `CEP: ${params.company.companyZipCode}`
      : "",
  ]
    .filter(Boolean)
    .join(" - ");

  const companyContactLine = [
    params.company.companyPhone,
    params.company.companyWhatsapp,
    params.company.companyEmail,
    params.company.companyWebsite,
  ]
    .filter(Boolean)
    .join(" | ");

  const companyLegalName =
    params.company.companyLegalName || "AMAZONIKA Engenharia & Meio Ambiente";

  const companyCnpj = params.company.companyCnpj || "-";

  const content = `
    <p style="font-size:17px;margin:0 0 18px;">
      Prezado(a) ${escapeHtml(params.clientName)},
    </p>

    <p style="font-size:17px;margin:0 0 24px;line-height:1.6;">
      Seguem as informações do seu agendamento de reunião com a equipe técnica da
      <strong>${escapeHtml(companyLegalName)}</strong>.
    </p>

    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
      ${buildInfoCard("Protocolo", escapeHtml(params.protocolNumber))}
      ${buildInfoCard("Serviço / Assunto", escapeHtml(params.serviceName))}
      ${buildInfoCard(
        "Data e Hora",
        `${escapeHtml(params.date)} às ${escapeHtml(params.time)}${
          params.endTime ? ` até ${escapeHtml(params.endTime)}` : ""
        }`
      )}
      ${buildInfoCard(
        "Engenheiro Responsável",
        escapeHtml(params.managerName),
        "#155f96"
      )}
      ${buildInfoCard("Meio da Reunião", escapeHtml(params.meetingType))}
      ${buildInfoCard("Local / Link", escapeHtml(params.locationOrLink))}
    </table>

    <p style="font-size:16px;margin:26px 0 0;line-height:1.6;">
      Caso seja necessário reagendar ou complementar informações, entre em contato
      com a equipe de atendimento.
    </p>

    <p style="font-size:16px;margin:26px 0 0;line-height:1.5;">
      Atenciosamente,<br/>
      <strong style="color:#0f4f3a;">${escapeHtml(companyLegalName)}</strong><br/>
      CNPJ: ${escapeHtml(companyCnpj)}
      ${
        companyAddressLine
          ? `<br/><span style="color:#66766e;">${escapeHtml(
              companyAddressLine
            )}</span>`
          : ""
      }
      ${
        companyContactLine
          ? `<br/><span style="color:#66766e;">${escapeHtml(
              companyContactLine
            )}</span>`
          : ""
      }
    </p>
  `;

  return buildEmailLayout(
    content,
    {
      eyebrow:
        "AGENDA TÉCNICA",
      title:
        "Agendamento de Reunião",
      subtitle:
        `Protocolo ${params.protocolNumber}`,
    }
  );
}

function buildManagerAppointmentEmail(params: {
  protocolNumber: string;
  clientName: string;
  clientEmail: string;
  clientPhone: string;
  serviceName: string;
  description: string;
  managerName: string;
  date: string;
  time: string;
  endTime: string;
  meetingType: string;
  locationOrLink: string;
  notes: string;
  company: CompanySettings;
}) {
  const companyAddressLine = [
    params.company.companyAddress,
    params.company.companyCity,
    params.company.companyState,
    params.company.companyZipCode
      ? `CEP: ${params.company.companyZipCode}`
      : "",
  ]
    .filter(Boolean)
    .join(" - ");

  const companyContactLine = [
    params.company.companyPhone,
    params.company.companyWhatsapp,
    params.company.companyEmail,
    params.company.companyWebsite,
  ]
    .filter(Boolean)
    .join(" | ");

  const companyLegalName =
    params.company.companyLegalName || "AMAZONIKA Engenharia & Meio Ambiente";

  const companyCnpj = params.company.companyCnpj || "-";

  const content = `
    <h1 style="margin:0 0 22px;color:#0f4f3a;font-size:32px;line-height:1.15;">
      Novo Agendamento Técnico
    </h1>

    <p style="font-size:17px;margin:0 0 18px;">
      Prezado(a) Engenheiro(a) ${escapeHtml(params.managerName)},
    </p>

    <p style="font-size:17px;margin:0 0 24px;line-height:1.6;">
      Um agendamento de reunião foi marcado com
      <strong>${escapeHtml(params.clientName)}</strong> sobre o assunto
      <strong>${escapeHtml(params.serviceName)}</strong>.
    </p>

    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
      ${buildInfoCard("Protocolo", escapeHtml(params.protocolNumber))}
      ${buildInfoCard("Cliente", escapeHtml(params.clientName))}
      ${buildInfoCard(
        "Contato do Cliente",
        `${escapeHtml(params.clientPhone)} | ${escapeHtml(params.clientEmail)}`
      )}
      ${buildInfoCard("Serviço / Assunto", escapeHtml(params.serviceName))}
      ${buildInfoCard(
        "Data e Hora",
        `${escapeHtml(params.date)} às ${escapeHtml(params.time)}${
          params.endTime ? ` até ${escapeHtml(params.endTime)}` : ""
        }`
      )}
      ${buildInfoCard("Meio da Reunião", escapeHtml(params.meetingType))}
      ${buildInfoCard("Local / Link", escapeHtml(params.locationOrLink))}
      ${buildInfoCard(
        "Descrição da Demanda",
        escapeHtml(params.description || "-"),
        "#155f96"
      )}
      ${buildInfoCard(
        "Observações do Agendamento",
        escapeHtml(params.notes || "-"),
        "#155f96"
      )}
    </table>

    <p style="font-size:16px;margin:26px 0 0;line-height:1.6;">
      O PDF do protocolo/agendamento segue anexo para conferência e registro.
    </p>

    <p style="font-size:16px;margin:26px 0 0;line-height:1.5;">
      Atenciosamente,<br/>
      <strong style="color:#0f4f3a;">SIS Amazonika</strong><br/>
      <strong style="color:#0f4f3a;">${escapeHtml(companyLegalName)}</strong><br/>
      CNPJ: ${escapeHtml(companyCnpj)}
      ${
        companyAddressLine
          ? `<br/><span style="color:#66766e;">${escapeHtml(
              companyAddressLine
            )}</span>`
          : ""
      }
      ${
        companyContactLine
          ? `<br/><span style="color:#66766e;">${escapeHtml(
              companyContactLine
            )}</span>`
          : ""
      }
    </p>
  `;

  return buildEmailLayout(
    content,
    {
      eyebrow:
        "AGENDA TÉCNICA",
      title:
        "Novo Agendamento Técnico",
      subtitle:
        `Protocolo ${params.protocolNumber}`,
    }
  );
}


function formatDateTimeBR(value: string | Date | null | undefined) {
  if (!value) return "-";

  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Belem",
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(value));
}

function getEmailImageAttachments() {
  const headerPath = path.join(
    process.cwd(),
    "public",
    "email",
    "email-header.png"
  );

  const footerPath = path.join(
    process.cwd(),
    "public",
    "email",
    "email-footer.png"
  );

  const attachments: any[] = [];

  if (fs.existsSync(headerPath)) {
    attachments.push({
      filename: "email-header.png",
      path: headerPath,
      cid: "amazonika-header",
    });
  }

  if (fs.existsSync(footerPath)) {
    attachments.push({
      filename: "email-footer.png",
      path: footerPath,
      cid: "amazonika-footer",
    });
  }

  return attachments;
}


async function generateProtocolPdf(
  protocol: any,
  company: CompanySettings
): Promise<{
  fileName: string;
  filePath: string;
}> {
  const appointment = protocol.appointments?.[0];

  const outputDir = path.join(process.cwd(), "uploads", "protocols");
  fs.mkdirSync(outputDir, { recursive: true });

  const fileName = `protocolo-${protocol.protocolNumber}.pdf`;
  const filePath = path.join(outputDir, fileName);

  const headerPath = path.join(
    process.cwd(),
    "public",
    "email",
    "email-header.png"
  );

  const footerPath = path.join(
    process.cwd(),
    "public",
    "email",
    "email-footer.png"
  );

  const doc = new PDFDocument({
    size: "A4",
    margins: {
      top: 32,
      bottom: 62,
      left: 42,
      right: 42,
    },
  });

  const stream = fs.createWriteStream(filePath);
  doc.pipe(stream);

  const pageWidth = doc.page.width;
  const pageHeight = doc.page.height;
  const left = doc.page.margins.left;
  const right = doc.page.margins.right;
  const contentWidth = pageWidth - left - right;

  const colors = {
    green900: "#073d2b",
    green800: "#0b4b2d",
    green700: "#10603c",
    green100: "#e8f3ed",
    green050: "#f4faf6",
    blue700: "#0f4c81",
    border: "#d7e4dc",
    text: "#1f2d26",
    muted: "#66766e",
    light: "#f7faf8",
  };

  const companyLegalName =
    company.companyLegalName || "AMAZONIKA Engenharia & Meio Ambiente";

  const companyName = company.companyName || "AMAZONIKA";

  const companyCnpj = company.companyCnpj || "-";

  const companyAddressLine = [
    company.companyAddress,
    company.companyCity,
    company.companyState,
    company.companyZipCode ? `CEP: ${company.companyZipCode}` : "",
  ]
    .filter(Boolean)
    .join(" - ");

  const companyContactLine = [
    company.companyPhone,
    company.companyWhatsapp,
    company.companyEmail,
    company.companyWebsite,
  ]
    .filter(Boolean)
    .join(" | ");

  function safe(value: unknown, fallback = "-") {
    if (value === null || value === undefined) return fallback;
    const text = String(value).trim();
    return text ? text : fallback;
  }

  function formatDateOnlyBR(value?: string | Date | null) {
    if (!value) return "-";

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "-";

    return new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Belem",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    }).format(date);
  }

  function formatDateLongLocalBR(value?: string | Date | null) {
    if (!value) return "-";

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "-";

    return new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Belem",
      weekday: "long",
      day: "2-digit",
      month: "long",
      year: "numeric",
    }).format(date);
  }

  function formatTimeLocalBR(value?: string | Date | null) {
    if (!value) return "-";

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "-";

    return new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Belem",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  }

  function formatDateTimeLocalBR(value?: string | Date | null) {
    if (!value) return "-";

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "-";

    return new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Belem",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  }

  function statusLabel(value?: string | null) {
    const map: Record<string, string> = {
      NOVO: "Novo",
      AGENDADO: "Agendado",
      REUNIAO_REALIZADA: "Reunião realizada",
      PROPOSTA_ENVIADA: "Proposta enviada",
      ACORDO_FECHADO: "Acordo fechado",
      CONTRATO_ENVIADO: "Contrato enviado",
      AGUARDANDO_ASSINATURA: "Aguardando assinatura",
      CONTRATO_ASSINADO: "Contrato assinado",
      EM_EXECUCAO: "Em execução",
      AGUARDANDO_DOCUMENTOS: "Aguardando documentos",
      AGUARDANDO_ORGAO_PUBLICO: "Aguardando órgão público",
      FINALIZADO: "Finalizado",
      CANCELADO: "Cancelado",
    };

    if (!value) return "-";
    return map[value] || value;
  }

  function drawFooter() {
    const footerY = pageHeight - 64;

    if (fs.existsSync(footerPath)) {
      doc.image(footerPath, left, footerY - 8, {
        fit: [contentWidth, 52],
        align: "center",
        valign: "center",
      });
      return;
    }

    doc
      .moveTo(left, footerY - 10)
      .lineTo(left + contentWidth, footerY - 10)
      .strokeColor(colors.border)
      .lineWidth(1)
      .stroke();

    doc
      .font("Helvetica-Bold")
      .fontSize(8.8)
      .fillColor(colors.green800)
      .text(`${companyLegalName} — CNPJ: ${companyCnpj}`, left, footerY, {
        width: contentWidth,
        align: "center",
      });

    if (companyAddressLine) {
      doc
        .font("Helvetica")
        .fontSize(8)
        .fillColor(colors.muted)
        .text(companyAddressLine, left, footerY + 13, {
          width: contentWidth,
          align: "center",
        });
    }

    if (companyContactLine) {
      doc
        .font("Helvetica")
        .fontSize(8)
        .fillColor(colors.muted)
        .text(companyContactLine, left, footerY + 25, {
          width: contentWidth,
          align: "center",
        });
    }
  }

  function addPageIfNeeded(requiredHeight: number) {
    const usableBottom = pageHeight - 96;

    if (doc.y + requiredHeight > usableBottom) {
      drawFooter();
      doc.addPage();
      doc.y = 42;
    }
  }

  function roundedPanel(
    x: number,
    y: number,
    width: number,
    height: number,
    fill = "#ffffff"
  ) {
    doc
      .roundedRect(x, y, width, height, 12)
      .fillAndStroke(fill, colors.border);
  }

  function drawSectionTitle(title: string) {
    addPageIfNeeded(42);

    const y = doc.y;

    doc.roundedRect(left, y, 8, 26, 4).fill(colors.green700);

    doc
      .font("Helvetica-Bold")
      .fontSize(15)
      .fillColor(colors.green900)
      .text(title, left + 18, y + 5, {
        width: contentWidth - 18,
      });

    doc.y = y + 38;
  }

  function drawInfoRow(
    label: string,
    value: string,
    x: number,
    y: number,
    width: number
  ) {
    doc
      .font("Helvetica-Bold")
      .fontSize(8.8)
      .fillColor(colors.green900)
      .text(label.toUpperCase(), x, y, {
        width,
      });

    doc
      .font("Helvetica")
      .fontSize(10.5)
      .fillColor(colors.text)
      .text(value, x, y + 13, {
        width,
        lineGap: 2,
      });

    return doc.y;
  }

  function drawTwoColumnCard(
    rows: Array<{
      label: string;
      value: string;
    }>
  ) {
    const cardX = left;
    const cardY = doc.y;
    const gap = 18;
    const colWidth = (contentWidth - gap) / 2;
    const rowHeight = 45;
    const rowsCount = Math.ceil(rows.length / 2);
    const cardHeight = 22 + rowsCount * rowHeight;

    addPageIfNeeded(cardHeight + 20);

    const actualY = doc.y;
    roundedPanel(cardX, actualY, contentWidth, cardHeight, colors.green050);

    const innerY = actualY + 15;

    rows.forEach((item, index) => {
      const col = index % 2;
      const row = Math.floor(index / 2);

      const x = left + 18 + col * (colWidth + gap);
      const y = innerY + row * rowHeight;

      drawInfoRow(item.label, item.value, x, y, colWidth - 18);
    });

    doc.y = cardY + cardHeight + 20;
  }

  function drawFullTextCard(label: string, value: string) {
    addPageIfNeeded(88);

    const x = left;
    const y = doc.y;
    const padding = 16;

    const textWidth = contentWidth - padding * 2;

    const textHeight = doc
      .font("Helvetica")
      .fontSize(10.5)
      .heightOfString(value, {
        width: textWidth,
        lineGap: 3,
      });

    const cardHeight = Math.max(76, textHeight + 48);

    roundedPanel(x, y, contentWidth, cardHeight, "#ffffff");

    doc
      .font("Helvetica-Bold")
      .fontSize(8.8)
      .fillColor(colors.green900)
      .text(label.toUpperCase(), x + padding, y + padding, {
        width: textWidth,
      });

    doc
      .font("Helvetica")
      .fontSize(10.5)
      .fillColor(colors.text)
      .text(value, x + padding, y + padding + 17, {
        width: textWidth,
        lineGap: 3,
        align: "left",
      });

    doc.y = y + cardHeight + 20;
  }

  function drawBadge(text: string, x: number, y: number, color = colors.green800) {
    const badgeWidth = Math.max(94, doc.widthOfString(text) + 28);

    doc.roundedRect(x, y, badgeWidth, 24, 12).fill(color);

    doc
      .font("Helvetica-Bold")
      .fontSize(8.8)
      .fillColor("#ffffff")
      .text(text, x, y + 7, {
        width: badgeWidth,
        align: "center",
      });

    return badgeWidth;
  }

  let currentY = doc.page.margins.top;

  if (fs.existsSync(headerPath)) {
    doc.image(headerPath, left, currentY, {
      fit: [contentWidth, 132],
      align: "center",
      valign: "center",
    });

    currentY += 142;
  } else {
    roundedPanel(left, currentY, contentWidth, 84, colors.green050);

    doc
      .font("Helvetica-Bold")
      .fontSize(23)
      .fillColor(colors.green800)
      .text(companyName, left + 24, currentY + 19, {
        width: contentWidth - 48,
      });

    doc
      .font("Helvetica")
      .fontSize(11.5)
      .fillColor(colors.text)
      .text(companyLegalName, left + 26, currentY + 50, {
        width: contentWidth - 52,
      });

    currentY += 100;
  }

  const metaY = currentY + 4;
  const metaHeight = 78;

  roundedPanel(left, metaY, contentWidth, metaHeight, "#ffffff");

  doc
    .font("Helvetica-Bold")
    .fontSize(9)
    .fillColor(colors.muted)
    .text("PROTOCOLO DE AGENDAMENTO", left + 18, metaY + 14, {
      width: contentWidth - 36,
    });

  doc
    .font("Helvetica-Bold")
    .fontSize(19)
    .fillColor(colors.green900)
    .text(safe(protocol.protocolNumber), left + 18, metaY + 31, {
      width: contentWidth * 0.56,
    });

  drawBadge(statusLabel(protocol.status), left + contentWidth - 150, metaY + 24);

  doc
    .font("Helvetica")
    .fontSize(9)
    .fillColor(colors.muted)
    .text(`Emitido em ${formatDateTimeLocalBR(new Date())}`, left + 18, metaY + 56, {
      width: contentWidth - 36,
    });

  doc.y = metaY + metaHeight + 24;

  drawSectionTitle("1. Dados do Cliente");

  const clientAddressParts = [
    protocol.client?.address,
    protocol.client?.city,
    protocol.client?.state,
  ].filter(Boolean);

  drawTwoColumnCard([
    {
      label: "Cliente",
      value: safe(protocol.client?.name),
    },
    {
      label: "CPF/CNPJ",
      value: safe(protocol.client?.cpfCnpj),
    },
    {
      label: "E-mail",
      value: safe(protocol.client?.email),
    },
    {
      label: "Telefone",
      value: safe(protocol.client?.phone),
    },
    {
      label: "WhatsApp",
      value: safe(protocol.client?.whatsapp),
    },
    {
      label: "Endereço",
      value: clientAddressParts.length ? clientAddressParts.join(" - ") : "-",
    },
  ]);

  drawSectionTitle("2. Serviço Solicitado");

  drawTwoColumnCard([
    {
      label: "Tipo de serviço",
      value: safe(protocol.serviceType?.name),
    },
    {
      label: "Status",
      value: statusLabel(protocol.status),
    },
    {
      label: "Prioridade",
      value: safe(protocol.priority),
    },
    {
      label: "Prazo previsto",
      value: protocol.deadlineDate
        ? formatDateOnlyBR(protocol.deadlineDate)
        : "-",
    },
  ]);

  drawFullTextCard("Descrição da demanda", safe(protocol.description));

  drawSectionTitle("3. Agendamento");

  const scheduledStartTime = formatTimeLocalBR(appointment?.scheduledAt);

  const scheduledEndTime = appointment?.scheduledEndAt
    ? formatTimeLocalBR(appointment.scheduledEndAt)
    : "";

  const scheduleTime = scheduledEndTime
    ? `${scheduledStartTime} até ${scheduledEndTime}`
    : scheduledStartTime;

  const meetingPlace =
    appointment?.location || appointment?.meetingLink || "Não informado";

  drawTwoColumnCard([
    {
      label: "Gestor/Engenheiro responsável",
      value: safe(appointment?.manager?.name),
    },
    {
      label: "E-mail do gestor",
      value: safe(appointment?.manager?.email),
    },
    {
      label: "Data da reunião",
      value: formatDateLongLocalBR(appointment?.scheduledAt),
    },
    {
      label: "Horário",
      value: scheduleTime,
    },
    {
      label: "Meio da reunião",
      value: safe(appointment?.meetingType),
    },
    {
      label: "Status do agendamento",
      value: safe(appointment?.status),
    },
  ]);

  drawFullTextCard("Local ou link da reunião", safe(meetingPlace));
  drawFullTextCard("Observações do agendamento", safe(appointment?.notes));

  if (protocol.documents?.length) {
    drawSectionTitle("4. Documentos Anexados");

    const rowHeight = 38;
    const cardHeight = 22 + protocol.documents.length * rowHeight;

    addPageIfNeeded(cardHeight + 18);

    const cardY = doc.y;
    roundedPanel(left, cardY, contentWidth, cardHeight, "#ffffff");

    let rowY = cardY + 14;

    protocol.documents.forEach((document: any, index: number) => {
      doc
        .font("Helvetica-Bold")
        .fontSize(10)
        .fillColor(colors.text)
        .text(
          `${index + 1}. ${safe(document.fileName, "Documento")}`,
          left + 16,
          rowY,
          {
            width: contentWidth - 32,
          }
        );

      doc
        .font("Helvetica")
        .fontSize(8.8)
        .fillColor(colors.muted)
        .text(
          `Tipo: ${safe(document.documentType)} | Inserido em: ${
            document.createdAt ? formatDateTimeLocalBR(document.createdAt) : "-"
          }`,
          left + 16,
          rowY + 15,
          {
            width: contentWidth - 32,
          }
        );

      rowY += rowHeight;
    });

    doc.y = cardY + cardHeight + 20;
  }

  addPageIfNeeded(92);

  const declarationY = doc.y;
  const declarationText = `Este protocolo registra as informações fornecidas no atendimento inicial junto à ${companyLegalName} e o respectivo agendamento de reunião técnica. A execução do serviço, prazos finais, valores e responsabilidades serão definidos conforme análise técnica e eventual formalização contratual.`;

  roundedPanel(left, declarationY, contentWidth, 82, colors.green050);

  doc
    .font("Helvetica")
    .fontSize(10.2)
    .fillColor(colors.text)
    .text(declarationText, left + 18, declarationY + 17, {
      width: contentWidth - 36,
      lineGap: 3,
      align: "justify",
    });

  doc.y = declarationY + 92;

  drawFooter();

  doc.end();

  await new Promise<void>((resolve, reject) => {
    stream.on("finish", () => resolve());
    stream.on("error", reject);
  });

  return {
    fileName,
    filePath,
  };
}

function generateToken(user: {
  id: number;
  name: string;
  email: string;
  role: UserRole;
}) {
  return jwt.sign(user, JWT_SECRET, { expiresIn: "7d" });
}

function authMiddleware(req: AuthRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    return res.status(401).json({ message: "Token não informado." });
  }

  const [, token] = authHeader.split(" ");

  if (!token) {
    return res.status(401).json({ message: "Token inválido." });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as AuthRequest["user"];
    req.user = decoded;
    return next();
  } catch {
    return res.status(401).json({ message: "Token expirado ou inválido." });
  }
}

function requireRoles(roles: UserRole[]) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ message: "Usuário não autenticado." });
    }

    const allowed =
      roles.includes(req.user.role) ||
      // Secretária usa o que o atendente usa (a lista fina fica em
      // restrictSecretaryAccess) e as rotas que a citam.
      (req.user.role === "SECRETARIA" && secretaryMayUseRoute(roles));

    if (!allowed) {
      return res.status(403).json({ message: "Acesso não autorizado." });
    }

    return next();
  };
}

async function nextProtocolNumber() {
  const year = new Date().getFullYear();

  const count = await prisma.protocol.count({
    where: {
      protocolNumber: {
        startsWith: `AMZ-${year}-`,
      },
    },
  });

  const sequence = String(count + 1).padStart(6, "0");

  return `AMZ-${year}-${sequence}`;
}


type SmtpSettings = {
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass: string;
  smtpFrom: string;
  companyAlertEmail: string;
  smtpSecure: boolean;
};



async function getSetting(key: string, fallback = "") {
  const setting = await prisma.systemSetting.findUnique({
    where: { key },
  });

  return setting?.value || fallback;
}

async function setSetting(key: string, value: string, group = "GENERAL") {
  return prisma.systemSetting.upsert({
    where: { key },
    update: { value, group },
    create: { key, value, group },
  });
}
type CompanySettings = {
  companyName: string;
  companyLegalName: string;
  companyCnpj: string;
  companyEmail: string;
  companyPhone: string;
  companyWhatsapp: string;
  companyWebsite: string;
  companyAddress: string;
  companyCity: string;
  companyState: string;
  companyZipCode: string;
  companyFooterText: string;
  bankName: string;
  bankAgency: string;
  bankAccount: string;
  bankAccountType: string;
  bankHolder: string;
  bankHolderDocument: string;
  pixKey: string;
};



async function getCompanySettings(): Promise<CompanySettings> {
  return {
    companyName: await getSetting(
      "COMPANY_NAME",
      "AMAZONIKA ENGENHARIA"
    ),
    companyLegalName: await getSetting(
      "COMPANY_LEGAL_NAME",
      "AMAZONIKA ENGENHARIA LTDA"
    ),
    companyCnpj: await getSetting("COMPANY_CNPJ", "49.158.834/0001-19"),
    companyEmail: await getSetting("COMPANY_EMAIL", ""),
    companyPhone: await getSetting("COMPANY_PHONE", ""),
    companyWhatsapp: await getSetting("COMPANY_WHATSAPP", ""),
    companyWebsite: await getSetting("COMPANY_WEBSITE", ""),
    companyAddress: await getSetting(
      "COMPANY_ADDRESS",
      "Av. Almirante Barroso, 620-B, Centro"
    ),
    companyCity: await getSetting("COMPANY_CITY", "Macapá"),
    companyState: await getSetting("COMPANY_STATE", "AP"),
    companyZipCode: await getSetting("COMPANY_ZIP_CODE", "68901-336"),
    companyFooterText: await getSetting(
      "COMPANY_FOOTER_TEXT",
      "Compromisso com soluções sustentáveis e responsabilidade ambiental."
    ),
    bankName: await getSetting("PROPOSAL_BANK_NAME"),
    bankAgency: await getSetting("PROPOSAL_BANK_AGENCY"),
    bankAccount: await getSetting("PROPOSAL_BANK_ACCOUNT"),
    bankAccountType: await getSetting("PROPOSAL_BANK_ACCOUNT_TYPE"),
    bankHolder: await getSetting("PROPOSAL_BANK_HOLDER"),
    bankHolderDocument: await getSetting("PROPOSAL_BANK_HOLDER_DOCUMENT"),
    pixKey: await getSetting("PROPOSAL_PIX_KEY"),
  };
}

async function saveCompanySettings(data: Partial<CompanySettings>) {
  const entries: Array<[string, string | undefined]> = [
    ["COMPANY_NAME", data.companyName],
    ["COMPANY_LEGAL_NAME", data.companyLegalName],
    ["COMPANY_CNPJ", data.companyCnpj],
    ["COMPANY_EMAIL", data.companyEmail],
    ["COMPANY_PHONE", data.companyPhone],
    ["COMPANY_WHATSAPP", data.companyWhatsapp],
    ["COMPANY_WEBSITE", data.companyWebsite],
    ["COMPANY_ADDRESS", data.companyAddress],
    ["COMPANY_CITY", data.companyCity],
    ["COMPANY_STATE", data.companyState],
    ["COMPANY_ZIP_CODE", data.companyZipCode],
    ["COMPANY_FOOTER_TEXT", data.companyFooterText],
    ["PROPOSAL_BANK_NAME", data.bankName],
    ["PROPOSAL_BANK_AGENCY", data.bankAgency],
    ["PROPOSAL_BANK_ACCOUNT", data.bankAccount],
    ["PROPOSAL_BANK_ACCOUNT_TYPE", data.bankAccountType],
    ["PROPOSAL_BANK_HOLDER", data.bankHolder],
    ["PROPOSAL_BANK_HOLDER_DOCUMENT", data.bankHolderDocument],
    ["PROPOSAL_PIX_KEY", data.pixKey],
  ];

  for (const [key, value] of entries) {
    if (value === undefined) continue;
    await setSetting(key, typeof value === "string" ? value.trim() : "", "COMPANY");
  }

  return getCompanySettings();
}

async function getSmtpSettings(): Promise<SmtpSettings> {
  const smtpHost = await getSetting("SMTP_HOST", process.env.SMTP_HOST || "");
  const smtpPort = Number(
    await getSetting("SMTP_PORT", process.env.SMTP_PORT || "587")
  );
  const smtpUser = await getSetting("SMTP_USER", process.env.SMTP_USER || "");
  const smtpPass = await getSetting("SMTP_PASS", process.env.SMTP_PASS || "");
  const smtpFrom = await getSetting(
    "SMTP_FROM",
    process.env.SMTP_FROM || `SIS Amazonika <${smtpUser}>`
  );
  const companyAlertEmail = await getSetting(
    "COMPANY_ALERT_EMAIL",
    process.env.COMPANY_ALERT_EMAIL || ""
  );

  const smtpSecureRaw = await getSetting(
    "SMTP_SECURE",
    process.env.SMTP_SECURE || "false"
  );

  return {
    smtpHost,
    smtpPort,
    smtpUser,
    smtpPass,
    smtpFrom,
    companyAlertEmail,
    smtpSecure: smtpPort === 465 || smtpSecureRaw === "true",
  };
}

async function createTransporterFromSettings() {
  const settings = await getSmtpSettings();

  const missingFields = [];

  if (!settings.smtpHost) missingFields.push("SMTP_HOST");
  if (!settings.smtpUser) missingFields.push("SMTP_USER");
  if (!settings.smtpPass) missingFields.push("SMTP_PASS");
  if (!settings.smtpFrom) missingFields.push("SMTP_FROM");

  if (missingFields.length > 0) {
    console.error("Campos SMTP ausentes:", missingFields);
    return null;
  }

  const secure = Number(settings.smtpPort) === 465;

  return nodemailer.createTransport({
    host: settings.smtpHost,
    port: Number(settings.smtpPort),
    secure,
    auth: {
      user: settings.smtpUser,
      pass: settings.smtpPass,
    },
    requireTLS: !secure,
    tls: {
      rejectUnauthorized: false,
    },
  });
}

function uniqueEmails(values: Array<string | null | undefined>) {
  return Array.from(
    new Set(
      values
        .filter(Boolean)
        .map((email) => String(email).trim())
        .filter((email) => email.includes("@"))
    )
  );
}

async function sendAppointmentNotificationEmail(protocolId: number) {
  const protocol = await prisma.protocol.findUnique({
    where: { id: protocolId },
    include: {
      client: true,
      serviceType: true,
      appointments: {
        include: {
          manager: true,
        },
        orderBy: {
          scheduledAt: "desc",
        },
        take: 1,
      },
      documents: true,
    },
  });

  if (!protocol) {
    throw new Error("Protocolo não encontrado para envio de e-mail.");
  }

  const appointment = protocol.appointments[0];

  if (!appointment) {
    throw new Error(
      "Não existe agendamento vinculado a este protocolo para envio de e-mail."
    );
  }

  const settings = await getSmtpSettings();
  const company = await getCompanySettings();

  const transporter = await createTransporterFromSettings();

  if (!transporter) {
    const settingsDebug = {
      smtpHost: Boolean(settings.smtpHost),
      smtpPort: settings.smtpPort,
      smtpUser: Boolean(settings.smtpUser),
      smtpPass: Boolean(settings.smtpPass),
      smtpFrom: Boolean(settings.smtpFrom),
      companyAlertEmail: Boolean(settings.companyAlertEmail),
    };

    console.error("SMTP incompleto ao enviar agendamento:", {
      protocol: protocol.protocolNumber,
      settingsDebug,
    });

    throw new Error(
      "SMTP não configurado para envio de agendamento. Verifique host, porta, usuário, senha SMTP e remetente em Configurações > SMTP."
    );
  }

  const date = formatDateLongBR(appointment.scheduledAt);
  const time = formatTimeBR(appointment.scheduledAt);
  const endTime = formatTimeBR(appointment.scheduledEndAt);

  const locationOrLink =
    appointment.location || appointment.meetingLink || "Não informado";

  const pdf = await generateProtocolPdf(protocol, company);

  const attachments = [
    ...getEmailImageAttachments(),
    {
      filename: pdf.fileName,
      path: pdf.filePath,
      contentType: "application/pdf",
    },
  ];

  const clientEmail = protocol.client.email || "";
  const managerEmail = appointment.manager?.email || "";
  const companyEmail = settings.companyAlertEmail || "";

  const sentResults: any[] = [];

  if (clientEmail) {
    const clientHtml = buildClientAppointmentEmail({
      protocolNumber: protocol.protocolNumber,
      clientName: protocol.client.name,
      serviceName: protocol.serviceType.name,
      managerName: appointment.manager?.name || "-",
      date,
      time,
      endTime,
      meetingType: appointment.meetingType || "-",
      locationOrLink,
      company,
    });

    const info = await transporter.sendMail({
      from: settings.smtpFrom,
      to: clientEmail,
      subject: `Agendamento de Reunião — ${protocol.protocolNumber}`,
      html: clientHtml,
      attachments,
    });

    sentResults.push({
      type: "CLIENTE",
      to: clientEmail,
      messageId: info.messageId,
      accepted: info.accepted,
      rejected: info.rejected,
    });
  }

  const managerAndCompanyRecipients = uniqueEmails([managerEmail, companyEmail]);

  if (managerAndCompanyRecipients.length > 0) {
    const managerHtml = buildManagerAppointmentEmail({
      protocolNumber: protocol.protocolNumber,
      clientName: protocol.client.name,
      clientEmail: protocol.client.email || "-",
      clientPhone: protocol.client.whatsapp || protocol.client.phone || "-",
      serviceName: protocol.serviceType.name,
      description: protocol.description || "-",
      managerName: appointment.manager?.name || "-",
      date,
      time,
      endTime,
      meetingType: appointment.meetingType || "-",
      locationOrLink,
      notes: appointment.notes || "-",
      company,
    });

    const info = await transporter.sendMail({
      from: settings.smtpFrom,
      to: managerAndCompanyRecipients,
      subject: `Novo agendamento técnico — ${protocol.protocolNumber}`,
      html: managerHtml,
      attachments,
    });

    sentResults.push({
      type: "GESTOR_EMPRESA",
      to: managerAndCompanyRecipients,
      messageId: info.messageId,
      accepted: info.accepted,
      rejected: info.rejected,
    });
  }

  await prisma.auditLog.create({
    data: {
      action: "SEND_APPOINTMENT_EMAIL",
      entity: "Protocol",
      entityId: String(protocol.id),
      description: `E-mails de agendamento enviados para o protocolo ${protocol.protocolNumber}.`,
      metadata: JSON.stringify({
        protocolNumber: protocol.protocolNumber,
        results: sentResults,
      }),
    },
  });

  console.log("Resultado envio agendamento:", sentResults);

  return {
    sent: sentResults.length > 0,
    results: sentResults,
  };
}

function generatePublicContractToken() {
  return crypto.randomBytes(32).toString("hex");
}


function generateContractSignatureOtpCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function hashContractSignatureOtpCode(params: {
  contractId: number;
  signerEmail: string;
  code: string;
}) {
  const secret =
    process.env.CONTRACT_SIGNATURE_SECRET ||
    process.env.JWT_SECRET ||
    "amazonika-local-dev-secret";

  return crypto
    .createHash("sha256")
    .update(
      [
        params.contractId,
        params.signerEmail.trim().toLowerCase(),
        params.code.trim(),
        secret,
      ].join(":")
    )
    .digest("hex");
}

function createContractSignatureHash(params: {
  contractId: number;
  signerRole: string;
  signerName: string;
  signerCpfCnpj: string;
  signerEmail: string;
  signedAt: Date;
  documentHash: string;
  ip?: string | null;
  userAgent?: string | null;
}) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        contractId: params.contractId,
        signerRole: params.signerRole,
        signerName: params.signerName,
        signerCpfCnpj: params.signerCpfCnpj,
        signerEmail: params.signerEmail.trim().toLowerCase(),
        signedAt: params.signedAt.toISOString(),
        documentHash: params.documentHash,
        ip: params.ip || null,
        userAgent: params.userAgent || null,
      })
    )
    .digest("hex");
}

function getContractSignatureRequestIp(req: any) {
  return (
    req.headers["x-forwarded-for"]
      ?.toString()
      .split(",")[0]
      ?.trim() ||
    req.socket?.remoteAddress ||
    null
  );
}

function getContractSignatureUserAgent(req: any) {
  return req.headers["user-agent"]?.toString() || null;
}

function generatePublicBillingChargeToken() {
  return crypto.randomBytes(32).toString("hex");
}

function generateBillingChargeVerificationHash(publicToken: string) {
  return crypto
    .createHash("sha256")
    .update(publicToken)
    .digest("hex");
}

function createBillingChargePublicFields() {
  const publicToken =
    generatePublicBillingChargeToken();

  return {
    publicToken,
    verificationHash:
      generateBillingChargeVerificationHash(publicToken),
  };
}


async function generateSignedContractPdf(
  contractId: number
): Promise<{
  fileName: string;
  filePath: string;
  publicPath: string;
}> {
  /*
   * =====================================================
   * CONTRATO E EVIDÊNCIAS
   * =====================================================
   */

  const contract =
    await prisma.contract.findUnique({
      where: {
        id: contractId,
      },

      include: {
        signatures: {
          orderBy: {
            signedAt: "asc",
          },
        },
      },
    });

  if (!contract) {
    throw new Error(
      "SIGNED_PDF_CONTRACT_NOT_FOUND"
    );
  }

  if (contract.status !== "ASSINADO") {
    throw new Error(
      "SIGNED_PDF_CONTRACT_NOT_SIGNED"
    );
  }

  const contractorSignature =
    contract.signatures.find(
      (signature) =>
        signature.signerRole === "CONTRATADA"
    );

  const clientSignature =
    contract.signatures.find(
      (signature) =>
        signature.signerRole === "CONTRATANTE"
    );

  if (
    !contractorSignature ||
    !clientSignature
  ) {
    throw new Error(
      "SIGNED_PDF_SIGNATURES_INCOMPLETE"
    );
  }

  if (
    !contractorSignature.contractRevisionId ||
    !clientSignature.contractRevisionId
  ) {
    throw new Error(
      "SIGNED_PDF_REVISION_MISMATCH"
    );
  }

  if (
    contractorSignature.contractRevisionId !==
      clientSignature.contractRevisionId
  ) {
    throw new Error(
      "SIGNED_PDF_SIGNATURE_REVISION_MISMATCH"
    );
  }

  if (
    contractorSignature.documentHash !==
      clientSignature.documentHash
  ) {
    throw new Error(
      "SIGNED_PDF_DOCUMENT_HASH_MISMATCH"
    );
  }

  /*
   * O PDF assinado é reproduzido exclusivamente
   * a partir do snapshot imutável materializado
   * no momento da assinatura da CONTRATADA.
   *
   * Dados vivos de cliente, empresa, serviço,
   * valores ou cronograma não participam da
   * reconstrução documental.
   */
  const frozenSigningDocument =
    await loadFrozenContractSigningDocument(
      {
        prisma,
      },

      contract.id,
      contractorSignature.contractRevisionId
    );

  if (
    frozenSigningDocument.revisionId !==
      contractorSignature.contractRevisionId ||
    frozenSigningDocument.revisionId !==
      clientSignature.contractRevisionId
  ) {
    throw new Error(
      "SIGNED_PDF_REVISION_MISMATCH"
    );
  }

  if (
    frozenSigningDocument.signingDocumentHash !==
      contractorSignature.documentHash ||
    frozenSigningDocument.signingDocumentHash !==
      clientSignature.documentHash
  ) {
    throw new Error(
      "SIGNED_PDF_DOCUMENT_HASH_MISMATCH"
    );
  }

  const signedSnapshot =
    frozenSigningDocument.snapshot;

  const signedRevision =
    signedSnapshot.revision;

  const signedCompany =
    signedSnapshot.company;

  const signedClient =
    signedSnapshot.client;

  const signedService =
    signedSnapshot.service;

  const signedContractData =
    signedSnapshot.contract;

  const signedPaymentSchedule =
    signedSnapshot.paymentSchedule;

  const contractValueCents =
    requireCanonicalCents(
      signedContractData.contractValueCents,
      "Valor total do contrato assinado"
    );

  const contractEntryAmountCents =
    requireCanonicalCents(
      signedContractData.entryAmountCents,
      "Entrada do contrato assinado"
    );

  const currentDocumentHash =
    frozenSigningDocument.signingDocumentHash;

  /*
   * =====================================================
   * IDENTIDADE VISUAL
   * =====================================================
   */

  const companyLogoPath =
    path.resolve(
      process.cwd(),
      "..",
      "public",
      "brand",
      "logo-amazonika.png"
    );

  const hasCompanyLogo =
    fs.existsSync(
      companyLogoPath
    );

  /*
   * =====================================================
   * ARQUIVO
   * =====================================================
   */

  const outputDir =
    path.join(
      process.cwd(),
      "uploads",
      "contracts"
    );

  fs.mkdirSync(
    outputDir,
    {
      recursive: true,
    }
  );

  const safeContractNumber =
    signedContractData.contractNumber
      .replace(
        /[^a-zA-Z0-9._-]+/g,
        "-"
      );

  const fileName =
    `${safeContractNumber}-assinado.pdf`;

  const filePath =
    path.join(
      outputDir,
      fileName
    );

  const publicPath =
    `/uploads/contracts/${fileName}`;

  /*
   * =====================================================
   * FORMATAÇÃO
   * =====================================================
   */

  const formatDateTime =
    (
      value:
        | Date
        | string
        | null
        | undefined
    ) => {
      if (!value) {
        return "-";
      }

      const date =
        new Date(value);

      if (
        Number.isNaN(
          date.getTime()
        )
      ) {
        return "-";
      }

      return new Intl.DateTimeFormat(
        "pt-BR",
        {
          timeZone:
            "America/Belem",

          day:
            "2-digit",

          month:
            "2-digit",

          year:
            "numeric",

          hour:
            "2-digit",

          minute:
            "2-digit",

          second:
            "2-digit",
        }
      ).format(date);
    };

  const formatDate =
    (
      value:
        | Date
        | string
        | null
        | undefined
    ) => {
      if (!value) {
        return "-";
      }

      const date =
        new Date(value);

      if (
        Number.isNaN(
          date.getTime()
        )
      ) {
        return "-";
      }

      return new Intl.DateTimeFormat(
        "pt-BR",
        {
          timeZone:
            "America/Belem",

          day:
            "2-digit",

          month:
            "2-digit",

          year:
            "numeric",
        }
      ).format(date);
    };

  const safeText =
    (
      value:
        unknown,
      fallback =
        "-"
    ) => {
      if (
        value === null ||
        value === undefined
      ) {
        return fallback;
      }

      const text =
        String(value).trim();

      return text || fallback;
    };

  const formatCpfCnpj =
    (
      value:
        unknown
    ) => {
      const digits =
        String(value ?? "")
          .replace(/\D/g, "");

      if (digits.length === 11) {
        return digits.replace(
          /(\d{3})(\d{3})(\d{3})(\d{2})/,
          "$1.$2.$3-$4"
        );
      }

      if (digits.length === 14) {
        return digits.replace(
          /(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/,
          "$1.$2.$3/$4-$5"
        );
      }

      return safeText(value);
    };

  const paymentModeLabel =
    (
      value:
        unknown
    ) => {
      const mode =
        String(value ?? "")
          .trim()
          .toUpperCase();

      const labels:
        Record<string, string> = {
          ENTRADA_PARCELAS:
            "Entrada + parcelas",

          PARCELADO:
            "Parcelado",

          AVISTA:
            "À vista",

          A_VISTA:
            "À vista",

          PIX:
            "PIX",

          BOLETO:
            "Boleto bancário",

          CARTAO:
            "Cartão",
        };

      return (
        labels[mode] ||
        safeText(value)
      );
    };

  const normalizeWebsite =
    (
      value:
        unknown
    ) => {
      return String(value ?? "")
        .trim()
        .replace(
          /^https?:\/\//i,
          ""
        )
        .replace(
          /\/$/,
          ""
        );
    };

  const methodLabel =
    (
      method:
        string
    ) => {
      if (
        method ===
        "INTERNAL_LOGIN"
      ) {
        return "Usuário interno autenticado";
      }

      if (
        method ===
        "OTP_EMAIL"
      ) {
        return "Código de confirmação (OTP) enviado por e-mail";
      }

      if (
        method ===
        "ICP_UPLOAD"
      ) {
        return "Certificado digital / ICP";
      }

      return method;
    };

  /*
   * =====================================================
   * PDF
   * =====================================================
   */

  const doc =
    new PDFDocument({
      size:
        "A4",

      margins: {
        top:
          34,

        bottom:
          40,

        left:
          48,

        right:
          48,
      },

      info: {
        Title:
          `Contrato ${signedContractData.contractNumber}`,

        Author:
          signedCompany.legalName ||
          signedCompany.name ||
          "AMAZONIKA",

        Subject:
          "Contrato de prestação de serviços assinado eletronicamente",
      },
    });

  const stream =
    fs.createWriteStream(
      filePath
    );

  doc.pipe(stream);

  const contentWidth =
    doc.page.width -
    doc.page.margins.left -
    doc.page.margins.right;

  const ensureSpace =
    (
      required:
        number
    ) => {
      if (
        doc.y + required >
        doc.page.height -
          doc.page.margins.bottom
      ) {
        doc.addPage();
      }
    };

  const heading =
    (
      title:
        string
    ) => {
      ensureSpace(42);

      doc
        .moveDown(0.45)
        .font(
          "Helvetica-Bold"
        )
        .fontSize(11.2)
        .fillColor(
          "#123c32"
        )
        .text(
          title,
          {
            width:
              contentWidth,
          }
        )
        .moveDown(0.18);
    };

  const paragraph =
    (
      value:
        unknown
    ) => {
      ensureSpace(34);

      doc
        .font(
          "Helvetica"
        )
        .fontSize(9.4)
        .fillColor(
          "#111827"
        )
        .text(
          safeText(value),
          {
            align:
              "justify",

            lineGap:
              1.6,

            width:
              contentWidth,
          }
        )
        .moveDown(0.28);
    };

  const labelValue =
    (
      label:
        string,
      value:
        unknown
    ) => {
      ensureSpace(22);

      doc
        .font(
          "Helvetica-Bold"
        )
        .fontSize(9.2)
        .fillColor(
          "#111827"
        )
        .text(
          `${label}: `,
          {
            continued:
              true,
          }
        )
        .font(
          "Helvetica"
        )
        .text(
          safeText(value),
          {
            lineGap:
              0.8,
          }
        );
    };

  /*
   * =====================================================
   * CABEÇALHO
   * =====================================================
   */

  if (hasCompanyLogo) {
    const logoWidth =
      48;

    const logoX =
      (
        doc.page.width -
        logoWidth
      ) / 2;

    doc.image(
      companyLogoPath,
      logoX,
      doc.y,
      {
        fit: [
          logoWidth,
          46,
        ],
        align:
          "center",
        valign:
          "center",
      }
    );

    doc.y +=
      50;
  }

  doc
    .font(
      "Helvetica-Bold"
    )
    .fontSize(13.5)
    .fillColor(
      "#123c32"
    )
    .text(
      signedCompany.name ||
        "AMAZONIKA ENGENHARIA",
      {
        align:
          "center",
      }
    );

  doc
    .moveDown(0.08)
    .font(
      "Helvetica"
    )
    .fontSize(8.6)
    .fillColor(
      "#334155"
    )
    .text(
      signedCompany.legalName ||
        "AMAZONIKA ENGENHARIA LTDA",
      {
        align:
          "center",
      }
    );

  doc
    .moveDown(0.06)
    .fontSize(8.1)
    .fillColor(
      "#475569"
    )
    .text(
      `CNPJ: ${formatCpfCnpj(
        signedCompany.cnpj
      )}`,
      {
        align:
          "center",
      }
    );

  const companyAddress =
    [
      signedCompany.address,
      signedCompany.city,
      signedCompany.state,
      signedCompany.zipCode
        ? `CEP ${signedCompany.zipCode}`
        : "",
    ]
      .filter(Boolean)
      .join(" - ");

  if (companyAddress) {
    doc.text(
      companyAddress,
      {
        align:
          "center",
      }
    );
  }

  const companyContact =
    [
      signedCompany.email,
      signedCompany.phone,
    ]
      .filter(Boolean)
      .join(" | ");

  if (companyContact) {
    doc.text(
      companyContact,
      {
        align:
          "center",
      }
    );
  }

  doc
    .moveDown(0.4)
    .strokeColor(
      "#cbd5e1"
    )
    .lineWidth(0.7)
    .moveTo(
      doc.page.margins.left,
      doc.y
    )
    .lineTo(
      doc.page.width -
        doc.page.margins.right,
      doc.y
    )
    .stroke();

  doc
    .moveDown(0.55)
    .font(
      "Helvetica-Bold"
    )
    .fontSize(15.5)
    .fillColor(
      "#111827"
    )
    .text(
      "CONTRATO DE PRESTAÇÃO DE SERVIÇOS",
      {
        align:
          "center",
      }
    );

  doc
    .moveDown(0.18)
    .fontSize(10)
    .fillColor(
      "#123c32"
    )
    .text(
      signedContractData.contractNumber,
      {
        align:
          "center",
      }
    );

  doc
    .moveDown(0.08)
    .font(
      "Helvetica"
    )
    .fontSize(8.8)
    .fillColor(
      "#475569"
    )
    .text(
      `Revisão contratual ${signedRevision.revisionNumber}`,
      {
        align:
          "center",
      }
    );

  doc
    .moveDown(0.35);

  /*
   * =====================================================
   * IDENTIFICAÇÃO
   * =====================================================
   */

  heading(
    "1. IDENTIFICAÇÃO DAS PARTES"
  );

  labelValue(
    "CONTRATADA",
    signedCompany.legalName ||
      signedCompany.name
  );

  labelValue(
    "CNPJ",
    formatCpfCnpj(
      signedCompany.cnpj
    )
  );

  doc.moveDown(0.25);

  labelValue(
    "CONTRATANTE",
    signedClient.name
  );

  labelValue(
    "CPF/CNPJ",
    formatCpfCnpj(
      signedClient.cpfCnpj
    )
  );

  labelValue(
    "E-mail",
    signedClient.email
  );

  if (
    signedClient.address
  ) {
    labelValue(
      "Endereço",
      signedClient.address
    );
  }

  /*
   * =====================================================
   * CONTEÚDO CONTRATUAL DA REVISÃO ASSINADA
   * =====================================================
   */

  heading(
    "2. CONTEÚDO CONTRATUAL"
  );

  for (
    const clause of
    signedRevision.clauses
  ) {
    heading(
      clause.title
    );

    paragraph(
      clause.body
    );
  }

  /*
   * =====================================================
   * CONDIÇÕES FINANCEIRAS CANÔNICAS
   * =====================================================
   */

  heading(
    "3. CONDIÇÕES FINANCEIRAS"
  );

  labelValue(
    "Serviço",
    signedService.name
  );

  labelValue(
    "Valor total",
    formatCurrencyBRFromCents(
      contractValueCents,
      "Valor total do contrato assinado"
    )
  );

  labelValue(
    "Entrada",
    formatCurrencyBRFromCents(
      contractEntryAmountCents,
      "Entrada do contrato assinado"
    )
  );

  labelValue(
    "Forma de pagamento",
    paymentModeLabel(
      signedContractData.paymentMode
    )
  );

  heading(
    "4. CRONOGRAMA FINANCEIRO"
  );

  for (
    const item of
    signedPaymentSchedule
  ) {
    const stage =
      item.type === "ENTRADA"
        ? "Entrada"
        : `Parcela ${item.installmentNumber}${
            item.totalInstallments
              ? ` de ${item.totalInstallments}`
              : ""
          }`;

    labelValue(
      stage,
      `${formatCurrencyBRFromCents(
        item.amountCents
      )} — vencimento em ${formatDate(
        item.dueDate
      )}`
    );
  }

  /*
   * =====================================================
   * CERTIFICADO
   * =====================================================
   */

  doc.addPage();

  doc
    .font(
      "Helvetica-Bold"
    )
    .fontSize(17)
    .fillColor(
      "#123c32"
    )
    .text(
      "CERTIFICADO DE ASSINATURAS ELETRÔNICAS",
      {
        align:
          "center",
      }
    );

  doc
    .moveDown(0.6)
    .font(
      "Helvetica"
    )
    .fontSize(9.5)
    .fillColor(
      "#475569"
    )
    .text(
      `Documento: ${signedContractData.contractNumber}`,
      {
        align:
          "center",
      }
    );

  doc
    .moveDown(1.5);

  paragraph(
    "Este certificado integra o instrumento contratual e registra as evidências eletrônicas associadas às manifestações de vontade das partes."
  );

  heading(
    "CONTRATADA"
  );

  labelValue(
    "Nome/Razão Social",
    contractorSignature.signerName
  );

  labelValue(
    "CPF/CNPJ",
    contractorSignature.signerCpfCnpj
  );

  labelValue(
    "E-mail",
    contractorSignature.signerEmail
  );

  labelValue(
    "Método",
    methodLabel(
      contractorSignature.method
    )
  );

  labelValue(
    "Data e hora",
    `${formatDateTime(
      contractorSignature.signedAt
    )} (America/Belem)`
  );

  labelValue(
    "IP registrado",
    contractorSignature.signerIp
  );

  doc
    .moveDown(0.4)
    .font(
      "Helvetica-Bold"
    )
    .fontSize(9)
    .text(
      "Identificador criptográfico da assinatura:"
    );

  doc
    .font(
      "Courier"
    )
    .fontSize(7.5)
    .fillColor(
      "#334155"
    )
    .text(
      contractorSignature.signatureHash,
      {
        width:
          contentWidth,
      }
    );

  heading(
    "CONTRATANTE"
  );

  labelValue(
    "Nome/Razão Social",
    clientSignature.signerName
  );

  labelValue(
    "CPF/CNPJ",
    clientSignature.signerCpfCnpj
  );

  labelValue(
    "E-mail",
    clientSignature.signerEmail
  );

  labelValue(
    "Método",
    methodLabel(
      clientSignature.method
    )
  );

  labelValue(
    "Data e hora",
    `${formatDateTime(
      clientSignature.signedAt
    )} (America/Belem)`
  );

  labelValue(
    "IP registrado",
    clientSignature.signerIp
  );

  doc
    .moveDown(0.4)
    .font(
      "Helvetica-Bold"
    )
    .fontSize(9)
    .text(
      "Identificador criptográfico da assinatura:"
    );

  doc
    .font(
      "Courier"
    )
    .fontSize(7.5)
    .fillColor(
      "#334155"
    )
    .text(
      clientSignature.signatureHash,
      {
        width:
          contentWidth,
      }
    );

  heading(
    "INTEGRIDADE DO DOCUMENTO"
  );

  paragraph(
    "As duas assinaturas eletrônicas acima estão vinculadas à mesma revisão contratual e ao mesmo conteúdo por meio dos identificadores criptográficos registrados abaixo."
  );

  labelValue(
    "Revisão contratual assinada",
    `Revisão ${signedRevision.revisionNumber}`
  );

  doc
    .moveDown(0.35)
    .font(
      "Helvetica-Bold"
    )
    .fontSize(9)
    .fillColor(
      "#111827"
    )
    .text(
      "SHA-256 da revisão aprovada:"
    );

  doc
    .moveDown(0.3)
    .font(
      "Courier"
    )
    .fontSize(7.5)
    .fillColor(
      "#334155"
    )
    .text(
      frozenSigningDocument.revisionDocumentHash,
      {
        width:
          contentWidth,
      }
    );

  doc
    .moveDown(0.55);

  doc
    .font(
      "Helvetica-Bold"
    )
    .fontSize(9)
    .fillColor(
      "#111827"
    )
    .text(
      "SHA-256 do conteúdo contratual assinado:"
    );

  doc
    .moveDown(0.3)
    .font(
      "Courier"
    )
    .fontSize(7.5)
    .fillColor(
      "#334155"
    )
    .text(
      currentDocumentHash,
      {
        width:
          contentWidth,
      }
    );

  doc
    .moveDown(1.4)
    .font(
      "Helvetica"
    )
    .fontSize(8.5)
    .fillColor(
      "#64748b"
    )
    .text(
      "Documento gerado pelo SIS Amazonika a partir do conteúdo contratual e das evidências eletrônicas registradas no sistema.",
      {
        align:
          "center",
      }
    );

  // O PDF final é assinado com o e-CNPJ da CONTRATADA
  // (PAdES, ICP-Brasil), como o recibo financeiro.
  const contractPdfSigner =
    pdfSignerInfo();

  if (contractPdfSigner) {
    doc
      .moveDown(0.6)
      .font("Helvetica")
      .fontSize(8.5)
      .fillColor("#1f5135")
      .text(
        `Assinado digitalmente pela CONTRATADA (${contractPdfSigner.subjectName}) com certificado ICP-Brasil (e-CNPJ). Valide em validar.iti.gov.br.`,
        {
          align:
            "center",
        }
      );
  }

  doc.end();

  /*
   * Aguarda efetivamente a conclusão da escrita.
   */
  await new Promise<void>(
    (
      resolve,
      reject
    ) => {
      stream.on(
        "finish",
        resolve
      );

      stream.on(
        "error",
        reject
      );
    }
  );

  if (contractPdfSigner) {
    const signedPdf =
      await signPdfBuffer(
        fs.readFileSync(filePath),
        {
          reason:
            `Contrato ${signedContractData.contractNumber} - assinatura da CONTRATADA`,
          location:
            `${signedCompany.city || "Macapá"}/${signedCompany.state || "AP"}`,
          contactInfo:
            signedCompany.email || "",
        }
      );

    if (signedPdf.signed) {
      fs.writeFileSync(
        filePath,
        signedPdf.buffer
      );
    } else {
      console.error(
        `PDF do contrato ${signedContractData.contractNumber} ficou sem assinatura ICP:`,
        signedPdf.error || "certificado indisponível"
      );
    }
  }

  /*
   * Somente após o PDF existir integralmente
   * registramos seu caminho no contrato.
   */
  await prisma.contract.update({
    where: {
      id:
        contract.id,
    },

    data: {
      signedPdfPath:
        publicPath,
    },
  });

  return {
    fileName,
    filePath,
    publicPath,
  };
}


async function generateContractNumber() {
  const year = new Date().getFullYear();

  const count = await prisma.contract.count({
    where: {
      contractNumber: {
        startsWith: `CONT-${year}-`,
      },
    },
  });

  return `CONT-${year}-${String(count + 1).padStart(6, "0")}`;
}

function formatCurrencyBRFromCents(value: unknown, label = "Valor") {
  return formatCanonicalCents(value, label);
}

function getBillingChargeStageLabel(charge: any) {
  if (charge?.chargeType === "PARCELA") {
    const number = charge?.installmentNumber || "-";
    const total = charge?.totalInstallments || "-";
    return `parcela ${number}/${total}`;
  }

  if (charge?.chargeType === "AVULSA") {
    return "cobrança avulsa";
  }

  return "entrada";
}

function getBillingChargeStageTitle(charge: any) {
  if (charge?.chargeType === "PARCELA") {
    const number = charge?.installmentNumber || "-";
    const total = charge?.totalInstallments || "-";
    return `Parcela ${number}/${total}`;
  }

  if (charge?.chargeType === "AVULSA") {
    return "Cobrança avulsa";
  }

  return "Entrada";
}

function getBillingChargeEmailTitle(charge: any) {
  if (charge?.chargeType === "PARCELA") {
    return "Cobrança da parcela";
  }

  if (charge?.chargeType === "AVULSA") {
    return "Cobrança avulsa";
  }

  return "Cobrança da entrada";
}

function getBillingChargePaymentPurpose(charge: any) {
  if (charge?.chargeType === "PARCELA") {
    return "Conforme contrato assinado, segue a cobrança da parcela contratual indicada no cronograma financeiro.";
  }

  if (charge?.chargeType === "AVULSA") {
    return "Segue cobrança avulsa vinculada ao protocolo informado.";
  }

  return "Conforme contrato assinado, segue a cobrança da entrada para início da mobilização da equipe técnica.";
}

function formatDateBR(value: Date | string | null | undefined) {
  if (!value) return "-";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return "-";

  return date.toLocaleDateString("pt-BR", {
    timeZone: "America/Belem",
  });
}

/*
 * Objeto do contrato montado a partir da proposta aceita:
 * descrição, escopo técnico e itens (com a descrição de cada
 * um), como o cliente viu na proposta.
 */
function normalizeContractText(value?: string | null) {
  return String(value || "")
    .replace(/\r\n/g, "\n")
    .trim();
}

function formatProposalItemsForContract(
  items?: Array<{
    serviceName: string;
    description?: string | null;
    quantity?: number | null;
    sortOrder?: number | null;
  }> | null
) {
  return [...(items || [])]
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
    .map((item, index) => {
      const quantity =
        item.quantity && item.quantity > 1
          ? ` (quantidade: ${item.quantity})`
          : "";
      const description = normalizeContractText(item.description);

      return `${index + 1}. ${normalizeContractText(item.serviceName)}${quantity}${
        description ? `: ${description}` : ""
      }`;
    })
    .join("\n");
}

function buildContractObjectText(params: {
  serviceName: string;
  proposalNumber: string;
  protocolNumber: string;
  description?: string | null;
  technicalScope?: string | null;
  items?: Parameters<typeof formatProposalItemsForContract>[0];
}) {
  const description = normalizeContractText(params.description);
  const technicalScope = normalizeContractText(params.technicalScope);
  const itemsText = formatProposalItemsForContract(params.items);

  const parts = [
    `O presente contrato tem por objeto a prestação de serviços técnicos de ${params.serviceName} pela CONTRATADA ao CONTRATANTE, conforme a proposta comercial ${params.proposalNumber}, aceita pelo CONTRATANTE e vinculada ao protocolo ${params.protocolNumber}, que integra este contrato.`,
  ];

  if (description) {
    parts.push(`Descrição dos serviços: ${description}`);
  }

  if (technicalScope && technicalScope !== description) {
    parts.push(`Escopo técnico: ${technicalScope}`);
  }

  if (itemsText) {
    parts.push(`Serviços contratados:\n${itemsText}`);
  }

  return parts.join("\n\n");
}

function buildContractHtmlSnapshot(params: {
  contractNumber: string;
  proposalNumber: string;
  protocolNumber: string;
  companyName: string;
  clientName: string;
  clientCpfCnpj?: string | null;
  clientEmail?: string | null;
  clientAddress?: string | null;
  serviceName: string;
  totalAmountCents: number;
  entryAmountCents: number;
  paymentMode: string;
  installmentQty?: number | null;
  installmentAmountCents?: number | null;
  paymentSchedule: Array<{
    type: "ENTRADA" | "PARCELA";
    installmentNumber: number;
    totalInstallments: number | null;
    amountCents: number;
    dueDate: Date;
  }>;
  objectText: string;
  obligationsText: string;
  paymentText: string;
  deadlineText: string;
  legalText: string;
}) {
  const installments =
    params.installmentQty &&
    params.installmentAmountCents !== null &&
    params.installmentAmountCents !== undefined
      ? `${params.installmentQty} parcela(s) de ${formatCurrencyBRFromCents(
          params.installmentAmountCents,
          "Valor da parcela do contrato"
        )}`
      : "Não aplicável";

  const paymentScheduleRows = params.paymentSchedule
    .map((item) => {
      const label =
        item.type === "ENTRADA"
          ? "Entrada"
          : `Parcela ${item.installmentNumber}${
              item.totalInstallments
                ? ` de ${item.totalInstallments}`
                : ""
            }`;

      return `
        <tr>
          <td>${label}</td>
          <td>${formatCurrencyBRFromCents(item.amountCents)}</td>
          <td>${formatDateBR(item.dueDate)}</td>
        </tr>
      `;
    })
    .join("");

  const paymentScheduleHtml =
    params.paymentSchedule.length > 0
      ? `
        <h3>Cronograma financeiro contratado</h3>
        <table style="width:100%;border-collapse:collapse;">
          <thead>
            <tr>
              <th style="text-align:left;">Etapa</th>
              <th style="text-align:left;">Valor</th>
              <th style="text-align:left;">Vencimento</th>
            </tr>
          </thead>
          <tbody>
            ${paymentScheduleRows}
          </tbody>
        </table>
      `
      : "";

  return `
    <section>
      <h1>Contrato de Prestação de Serviços</h1>

      <p><strong>Contrato:</strong> ${params.contractNumber}</p>
      <p><strong>Proposta vinculada:</strong> ${params.proposalNumber}</p>
      <p><strong>Protocolo:</strong> ${params.protocolNumber}</p>

      <h2>Contratada</h2>
      <p>${params.companyName}</p>

      <h2>Contratante</h2>
      <p><strong>Nome/Razão Social:</strong> ${params.clientName}</p>
      <p><strong>CPF/CNPJ:</strong> ${params.clientCpfCnpj || "-"}</p>
      <p><strong>E-mail:</strong> ${params.clientEmail || "-"}</p>
      <p><strong>Endereço:</strong> ${params.clientAddress || "-"}</p>

      <h2>Objeto</h2>
      <p>${escapeHtml(params.objectText).replace(/\n/g, "<br />")}</p>

      <h2>Obrigações</h2>
      <p>${params.obligationsText}</p>

      <h2>Condições comerciais</h2>
      <p><strong>Serviço principal:</strong> ${params.serviceName}</p>
      <p><strong>Valor total:</strong> ${formatCurrencyBRFromCents(
        params.totalAmountCents,
        "Valor total do contrato"
      )}</p>
      <p><strong>Entrada:</strong> ${formatCurrencyBRFromCents(
        params.entryAmountCents,
        "Entrada do contrato"
      )}</p>
      <p><strong>Forma de pagamento:</strong> ${params.paymentMode}</p>
      <p><strong>Parcelamento:</strong> ${installments}</p>
      <p>${params.paymentText}</p>

      ${paymentScheduleHtml}

      <h2>Prazo</h2>
      <p>${params.deadlineText}</p>

      <h2>Cláusulas gerais</h2>
      <p>${params.legalText}</p>
    </section>
  `;
}

app.post(
  "/proposals/:id/generate-contract",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const proposalId = Number(req.params.id);

      if (!proposalId) {
        return res.status(400).json({
          message: "ID da proposta inválido.",
        });
      }

      const proposal = await prisma.proposal.findUnique({
        where: {
          id: proposalId,
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: {
                include: {
                  defaultContractTemplate: {
                    include: {
                      versions: {
                        where: {
                          status: "ATIVA",
                        },
                        orderBy: {
                          versionNumber: "desc",
                        },
                        take: 1,
                        include: {
                          clauses: {
                            orderBy: [
                              { sortOrder: "asc" },
                              { id: "asc" },
                            ],
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          items: {
            orderBy: {
              sortOrder: "asc",
            },
          },
          paymentSchedule: {
            orderBy: [
              { dueDate: "asc" },
              { installmentNumber: "asc" },
            ],
          },
        },
      });

      if (!proposal) {
        return res.status(404).json({
          message: "Proposta não encontrada.",
        });
      }

      if (proposal.status !== "ACEITA") {
        return res.status(400).json({
          message:
            "Somente propostas aceitas pelo cliente podem gerar contrato.",
        });
      }

      const existingContract = await prisma.contract.findFirst({
        where: {
          proposalId: proposal.id,
          status: {
            not: "CANCELADO",
          },
        },
      });

      if (existingContract) {
        return res.status(400).json({
          message:
            "Esta proposta já possui contrato gerado. Cancele ou substitua o contrato existente antes de gerar outro.",
        });
      }

      if (!proposal.paymentSchedule || proposal.paymentSchedule.length === 0) {
        return res.status(400).json({
          message:
            "A proposta aceita não possui cronograma financeiro detalhado. Revise a proposta antes de gerar o contrato.",
        });
      }

      const scheduleTotalCents = sumCents(
        proposal.paymentSchedule.map((item) =>
          assertPrismaIntCents(item.amountCents)
        )
      );

      const proposalTotalCents = requireCanonicalCents(
        proposal.totalAmountCents,
        "Valor total da proposta"
      );

      if (scheduleTotalCents !== proposalTotalCents) {
        return res.status(400).json({
          message:
            "O cronograma financeiro da proposta não corresponde ao valor total aprovado.",
        });
      }

      const company = await getCompanySettings();

      const contractNumber = await generateContractNumber();

      // ======================================================
      // ARQUITETURA CONTRATUAL V2
      //
      // Serviço sem template configurado:
      // mantém integralmente o fluxo legado.
      //
      // Serviço com template configurado:
      // exige template ativo + versão ATIVA e cria snapshot
      // estruturado da minuta no momento da geração.
      // ======================================================

      const configuredTemplate =
        proposal.protocol.serviceType.defaultContractTemplate;

      if (configuredTemplate && !configuredTemplate.active) {
        return res.status(409).json({
          code: "CONTRACT_TEMPLATE_INACTIVE",
          message:
            "O serviço possui um modelo contratual padrão inativo. Revise a configuração do catálogo antes de gerar o contrato.",
        });
      }

      const activeTemplateVersion =
        configuredTemplate?.versions?.[0] || null;

      if (
        configuredTemplate &&
        !activeTemplateVersion
      ) {
        return res.status(409).json({
          code: "CONTRACT_TEMPLATE_NO_ACTIVE_VERSION",
          message:
            "O modelo contratual padrão do serviço não possui uma versão ATIVA.",
        });
      }

      const objectText =
        req.body?.objectText ||
        buildContractObjectText({
          serviceName: proposal.protocol.serviceType.name,
          proposalNumber: proposal.proposalNumber,
          protocolNumber: proposal.protocol.protocolNumber,
          description: proposal.description,
          technicalScope: proposal.technicalScope,
          items: proposal.items,
        });

      const obligationsText =
        req.body?.obligationsText ||
        "A CONTRATADA compromete-se a executar os serviços conforme escopo técnico aprovado na proposta comercial, observadas as informações, documentos e condições fornecidas pelo CONTRATANTE. O CONTRATANTE compromete-se a fornecer documentos, informações e acessos necessários à adequada execução dos serviços.";

      const paymentScheduleText = proposal.paymentSchedule
        .map((item) => {
          const label =
            item.type === "ENTRADA"
              ? "Entrada"
              : `Parcela ${item.installmentNumber}${
                  item.totalInstallments
                    ? ` de ${item.totalInstallments}`
                    : ""
                }`;

          return `${label}: ${formatCurrencyBRFromCents(
            item.amountCents
          )}, vencimento em ${formatDateBR(item.dueDate)}`;
        })
        .join("; ");

      const paymentText =
        req.body?.paymentText ||
        `O pagamento observará integralmente o cronograma financeiro aprovado na proposta ${proposal.proposalNumber}: ${paymentScheduleText}. Os valores e vencimentos integram as condições comerciais deste contrato.`;

      const deadlineText =
        req.body?.deadlineText ||
        (proposal.executionDays
          ? `O prazo estimado para execução dos serviços é de ${proposal.executionDays} dia(s), contado(s) a partir da assinatura do contrato, pagamento da entrada e entrega completa dos documentos necessários.`
          : "O prazo de execução será definido conforme complexidade técnica, disponibilidade documental e condições operacionais do serviço contratado.");

      const legalText =
        req.body?.legalText ||
        "As partes declaram ciência de que alterações de escopo, ausência de documentos, exigências de órgãos públicos, necessidade de diligências complementares ou fatos supervenientes poderão impactar prazos e valores, mediante comunicação entre as partes.";

      /*
       * CONTRACT_SNAPSHOT_FINANCIAL_VALIDATION
       *
       * Todos os valores usados no novo snapshot estão em centavos.
       * O cronograma valida a composição antes de congelar o contrato.
       */
      const entryScheduleItem =
        proposal.paymentSchedule.find(
          (item) => item.type === "ENTRADA"
        );

      const proposalEntryAmountCents = requireCanonicalCents(
        proposal.entryAmountCents,
        "Entrada da proposta"
      );
      const proposalInstallmentAmountCents =
        proposal.installmentAmountCents === null ||
        proposal.installmentAmountCents === undefined
          ? null
          : requireCanonicalCents(
              proposal.installmentAmountCents,
              "Valor uniforme das parcelas da proposta"
            );

      if (
        entryScheduleItem &&
        proposalEntryAmountCents !==
          assertPrismaIntCents(entryScheduleItem.amountCents)
      ) {
        return res.status(400).json({
          message:
            "O valor da entrada da proposta diverge do cronograma financeiro. O contrato não foi gerado.",
        });
      }

      const templatePlaceholderValues = {
        CONTRATO_NUMERO: contractNumber,

        PROPOSTA_NUMERO:
          proposal.proposalNumber,

        PROTOCOLO_NUMERO:
          proposal.protocol.protocolNumber,

        CONTRATADA_NOME:
          company.companyName,

        CONTRATADA_RAZAO_SOCIAL:
          company.companyLegalName,

        CONTRATADA_CNPJ:
          company.companyCnpj,

        CONTRATADA_EMAIL:
          company.companyEmail,

        CONTRATADA_TELEFONE:
          company.companyPhone,

        CONTRATADA_ENDERECO:
          company.companyAddress,

        CONTRATANTE_NOME:
          proposal.client.name,

        CONTRATANTE_CPF_CNPJ:
          proposal.client.cpfCnpj,

        CONTRATANTE_EMAIL:
          proposal.client.email,

        CONTRATANTE_TELEFONE:
          proposal.client.phone,

        CONTRATANTE_ENDERECO:
          proposal.client.address,

        CONTRATANTE_CIDADE:
          proposal.client.city,

        CONTRATANTE_UF:
          proposal.client.state,

        SERVICO_NOME:
          proposal.protocol.serviceType.name,

        OBJETO_CONTRATO:
          objectText,

        PROPOSTA_DESCRICAO:
          proposal.description || "",

        PROPOSTA_ESCOPO:
          proposal.technicalScope || "",

        PROPOSTA_ITENS:
          formatProposalItemsForContract(proposal.items),

        VALOR_TOTAL:
          formatCurrencyBRFromCents(
            proposalTotalCents,
            "Valor total do contrato"
          ),

        VALOR_ENTRADA:
          formatCurrencyBRFromCents(
            proposalEntryAmountCents,
            "Entrada do contrato"
          ),

        FORMA_PAGAMENTO:
          String(proposal.paymentMode),

        PRAZO_EXECUCAO_DIAS:
          proposal.executionDays ?? "",

        DATA_CONTRATO:
          formatDateBR(new Date()),
      };

      const renderedTemplateClauses =
        activeTemplateVersion
          ? renderContractTemplateClauses(
              activeTemplateVersion.clauses,
              templatePlaceholderValues
            )
          : [];

      const unresolvedTemplatePlaceholders =
        collectUnresolvedContractPlaceholders(
          renderedTemplateClauses
        );

      if (
        unresolvedTemplatePlaceholders.length > 0
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_TEMPLATE_UNRESOLVED_PLACEHOLDERS",

          message:
            "O modelo contratual possui campos que ainda não podem ser preenchidos automaticamente.",

          placeholders:
            unresolvedTemplatePlaceholders,
        });
      }

      const htmlSnapshot = buildContractHtmlSnapshot({
        contractNumber,
        proposalNumber: proposal.proposalNumber,
        protocolNumber: proposal.protocol.protocolNumber,
        companyName:
          company.companyName || "AMAZONIKA Engenharia & Meio Ambiente",
        clientName: proposal.client.name,
        clientCpfCnpj: proposal.client.cpfCnpj,
        clientEmail: proposal.client.email,
        clientAddress: proposal.client.address,
        serviceName: proposal.protocol.serviceType.name,
        totalAmountCents: proposalTotalCents,
        entryAmountCents: proposalEntryAmountCents,
        paymentMode: proposal.paymentMode,
        installmentQty: proposal.installmentQty,
        installmentAmountCents: proposalInstallmentAmountCents,
        paymentSchedule: proposal.paymentSchedule.map((item) => ({
          type: item.type,
          installmentNumber: item.installmentNumber,
          totalInstallments: item.totalInstallments,
          amountCents: item.amountCents,
          dueDate: item.dueDate,
        })),
        objectText,
        obligationsText,
        paymentText,
        deadlineText,
        legalText,
      });

      const contract = await prisma.contract.create({
        data: {
          protocolId: proposal.protocolId,
          clientId: proposal.clientId,
          proposalId: proposal.id,
          createdById: req.user?.id || null,

          contractNumber,
          publicToken: generatePublicContractToken(),

          templateType: "CONTRATO_PRESTACAO_SERVICOS",
          status: "GERADO",

          ...(activeTemplateVersion
            ? {
                templateVersionId:
                  activeTemplateVersion.id,

                revisions: {
                  create: {
                    revisionNumber: 1,
                    status: "RASCUNHO",
                    title:
                      `Minuta inicial — ${contractNumber}`,

                    changeReason:
                      "Minuta inicial gerada automaticamente a partir do modelo contratual padrão do serviço.",

                    htmlSnapshot,

                    createdById:
                      req.user?.id || null,

                    clauses: {
                      create:
                        renderedTemplateClauses.map(
                          (clause) => ({
                            templateClauseId:
                              clause.templateClauseId,

                            libraryClauseId: null,

                            clauseKey:
                              clause.clauseKey,

                            title:
                              clause.title,

                            body:
                              clause.body,

                            sortOrder:
                              clause.sortOrder,

                            source:
                              "TEMPLATE" as const,

                            required:
                              clause.required,
                          })
                        ),
                    },
                  },
                },
              }
            : {}),

          ...proposalToContractMoney(
            proposalTotalCents,
            proposalEntryAmountCents
          ),
          paymentMode: proposal.paymentMode,

          title: `Contrato de Prestação de Serviços — ${proposal.protocol.protocolNumber}`,
          objectText,
          obligationsText,
          paymentText,
          deadlineText,
          legalText,
          htmlSnapshot,

          startDate: new Date(),
          deadlineDate: proposal.executionDays
            ? new Date(Date.now() + proposal.executionDays * 24 * 60 * 60 * 1000)
            : null,

          notes: `Contrato gerado automaticamente a partir da proposta ${proposal.proposalNumber}.`,

          paymentSchedule: {
            create: copyPaymentSchedule(proposal.paymentSchedule),
          },
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          proposal: true,
          revisions: {
            orderBy: {
              revisionNumber: "desc",
            },
            include: {
              clauses: {
                orderBy: [
                  { sortOrder: "asc" },
                  { id: "asc" },
                ],
              },
            },
          },

          paymentSchedule: {
            orderBy: [
              { dueDate: "asc" },
              { installmentNumber: "asc" },
            ],
            include: {
              dueDateExtensions: {
                orderBy: {
                  createdAt: "desc",
                },
                include: {
                  createdBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },
                  cancelledBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },
                },
              },
            },
          },
          createdBy: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      });

      // A assinatura, o envio e o link público exigem uma
      // revisão APROVADA. Aprovamos a minuta já na geração
      // para o contrato não nascer travado.
      try {
        await ensureApprovedContractRevision({
          prisma,
          contractId: contract.id,
          user: req.user,
          ipAddress: req.ip,
          origin: "geração automática do contrato",
        });
      } catch (approveError) {
        console.error(
          `Contrato ${contract.contractNumber} gerado, mas a minuta não foi aprovada automaticamente:`,
          approveError
        );
      }

      await prisma.proposal.update({
        where: {
          id: proposal.id,
        },
        data: {
          status: "CONVERTIDA_EM_CONTRATO",
        },
      });

      await prisma.protocol.update({
        where: {
          id: proposal.protocolId,
        },
        data: {
          status: "ACORDO_FECHADO",
        },
      });

      await createProposalHistory({
        protocolId: proposal.protocolId,
        proposalId: proposal.id,
        eventType: "CONTRATO_GERADO",
        title: `Contrato ${contract.contractNumber} gerado`,
        description: `Contrato gerado a partir da proposta aceita ${proposal.proposalNumber}.`,
        senderName: req.user?.name || null,
        senderEmail: req.user?.email || null,
        createdById: req.user?.id || null,
        metadata: {
          contractId: contract.id,
          contractNumber: contract.contractNumber,
          proposalNumber: proposal.proposalNumber,
          contractValue: contract.contractValue,
          contractValueCents: contract.contractValueCents,
          entryAmount: contract.entryAmount,
          entryAmountCents: contract.entryAmountCents,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "GENERATE_CONTRACT_FROM_PROPOSAL",
          entity: "Contract",
          entityId: String(contract.id),
          description: `Contrato ${contract.contractNumber} gerado a partir da proposta ${proposal.proposalNumber}.`,
          ipAddress: req.ip,
        },
      });

      return res.status(201).json({
        ...contract,
        publicUrl: `${process.env.FRONTEND_URL || ""}/contrato/${
          contract.publicToken
        }`,
      });
    } catch (error) {
      console.error("Erro ao gerar contrato:", error);

      if (error instanceof AmbiguousMoneyError) {
        return res.status(409).json({ code: error.code, message: error.message });
      }

      return res.status(500).json({
        message: "Erro ao gerar contrato.",
      });
    }
  }
);

app.get(
  "/contracts/:id",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID do contrato inválido.",
        });
      }

      const contract = await prisma.contract.findUnique({
        where: {
          id,
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          proposal: {
            include: {
              items: {
                orderBy: {
                  sortOrder: "asc",
                },
              },
            },
          },
          paymentSchedule: {
            orderBy: [
              { dueDate: "asc" },
              { installmentNumber: "asc" },
            ],
            include: {
              dueDateExtensions: {
                orderBy: {
                  createdAt: "desc",
                },
                include: {
                  createdBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },
                  cancelledBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },
                },
              },
            },
          },
          createdBy: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
          payments: true,
          signatures: {
            orderBy: {
              signedAt: "asc",
            },
          },
        },
      });

      if (!contract) {
        return res.status(404).json({
          message: "Contrato não encontrado.",
        });
      }

      return res.json({
        ...contract,
        publicUrl: `${process.env.FRONTEND_URL || ""}/contrato/${
          contract.publicToken
        }`,
      });
    } catch (error) {
      console.error("Erro ao buscar contrato:", error);

      return res.status(500).json({
        message: "Erro ao buscar contrato.",
      });
    }
  }
);

app.get(
  "/contracts",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const protocolId = req.query.protocolId
        ? Number(req.query.protocolId)
        : null;

      const contracts = await prisma.contract.findMany({
        where: protocolId ? { protocolId } : undefined,
        orderBy: {
          createdAt: "desc",
        },
        include: {
          revisions: {
            orderBy: {
              revisionNumber: "desc",
            },
            select: {
              id: true,
              revisionNumber: true,
              status: true,
              approvedAt: true,
            },
          },
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          proposal: true,
          paymentSchedule: {
            orderBy: [
              { dueDate: "asc" },
              { installmentNumber: "asc" },
            ],
            include: {
              dueDateExtensions: {
                orderBy: {
                  createdAt: "desc",
                },
                include: {
                  createdBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },
                  cancelledBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },
                },
              },
            },
          },
          payments: true,
          signatures: {
            orderBy: {
              signedAt: "asc",
            },
          },
        },
      });

      return res.json(
        contracts.map((contract) => ({
          ...contract,
          publicUrl: `${process.env.FRONTEND_URL || ""}/contrato/${
            contract.publicToken
          }`,
        }))
      );
    } catch (error) {
      console.error("Erro ao listar contratos:", error);

      return res.status(500).json({
        message: "Erro ao listar contratos.",
      });
    }
  }
);

/*
 * =========================================================
 * ASSINATURA INTERNA DA CONTRATADA
 * =========================================================
 *
 * A assinatura é realizada por usuário interno autenticado.
 * A identidade empresarial vem das configurações da empresa
 * e a identidade operacional fica vinculada ao req.user.
 */
app.post(
  "/contracts/:id/sign-contractor",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID do contrato inválido.",
        });
      }

      const contract = await prisma.contract.findUnique({
        where: {
          id,
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          proposal: true,
          signatures: {
            orderBy: {
              signedAt: "asc",
            },
          },
        },
      });

      if (!contract) {
        return res.status(404).json({
          message: "Contrato não encontrado.",
        });
      }

      if (contract.status !== "GERADO") {
        return res.status(400).json({
          message:
            "Somente contratos no status GERADO podem ser assinados inicialmente pela CONTRATADA.",
        });
      }

      const existingContractorSignature =
        contract.signatures.find(
          (signature) =>
            signature.signerRole === "CONTRATADA"
        );

      if (existingContractorSignature) {
        return res.status(400).json({
          message:
            "Este contrato já possui assinatura eletrônica da CONTRATADA.",
        });
      }

      if (!req.user?.id || !req.user?.name || !req.user?.email) {
        return res.status(401).json({
          message:
            "Não foi possível identificar o usuário interno responsável pela assinatura.",
        });
      }

      const company = await getCompanySettings();

      const signerName =
        company.companyLegalName ||
        company.companyName ||
        "AMAZONIKA Engenharia & Meio Ambiente";

      const signerCpfCnpj =
        company.companyCnpj?.trim();

      const signerEmail =
        (company.companyEmail ||
          req.user.email)
          .trim()
          .toLowerCase();

      if (!signerCpfCnpj) {
        return res.status(400).json({
          message:
            "O CNPJ da CONTRATADA não está configurado nas configurações da empresa.",
        });
      }

      if (!signerEmail) {
        return res.status(400).json({
          message:
            "O e-mail da CONTRATADA não está configurado.",
        });
      }

      const signedAt = new Date();

      const signerIp =
        getContractSignatureRequestIp(req);

      const signerUserAgent =
        getContractSignatureUserAgent(req);

      /*
       * Resolve a revisão APROVADA e o snapshot canônico
       * completo que será efetivamente assinado.
       */
      const signingDocument =
        await resolveContractSigningDocument(
          {
            prisma,

            getCompanySettings:
              async () => company,
          },

          contract.id
        );

      const documentHash =
        signingDocument.signingDocumentHash;

      const contractRevisionId =
        signingDocument.revisionId;

      const contractRevisionNumber =
        signingDocument.revisionNumber;

      const revisionDocumentHash =
        signingDocument.revisionDocumentHash;

      const signatureHash =
        createContractSignatureHash({
          contractId: contract.id,
          signerRole: "CONTRATADA",
          signerName,
          signerCpfCnpj,
          signerEmail,
          signedAt,
          documentHash,
          ip: signerIp,
          userAgent: signerUserAgent,
        });

      const acceptedTermsText =
        "A CONTRATADA, por intermédio de usuário interno autenticado e autorizado, declara que conferiu o instrumento contratual e manifesta sua vontade de assiná-lo eletronicamente.";

      const signature =
        await prisma.$transaction(
          async (tx) => {
            const currentContract =
              await tx.contract.findUnique({
                where: {
                  id: contract.id,
                },
                include: {
                  signatures: true,
                },
              });

            if (!currentContract) {
              throw new Error(
                "CONTRACT_NOT_FOUND"
              );
            }

            if (
              currentContract.status !== "GERADO"
            ) {
              throw new Error(
                "CONTRACT_NOT_AVAILABLE_FOR_CONTRACTOR_SIGNATURE"
              );
            }

            const alreadySigned =
              currentContract.signatures.some(
                (item) =>
                  item.signerRole ===
                  "CONTRATADA"
              );

            if (alreadySigned) {
              throw new Error(
                "CONTRACTOR_ALREADY_SIGNED"
              );
            }

            /*
             * Congela atomicamente o documento canônico
             * no primeiro ato de assinatura da CONTRATADA.
             *
             * Depois deste ponto, o documento histórico
             * passa a ser o snapshot persistido da revisão.
             */
            const frozenSigningDocument =
              await materializeContractSigningSnapshot(
                {
                  prisma:
                    tx,

                  getCompanySettings:
                    async () =>
                      company,
                },

                currentContract.id
              );

            const frozenDocumentHash =
              frozenSigningDocument
                .signingDocumentHash;

            const frozenRevisionId =
              frozenSigningDocument
                .revisionId;

            if (
              frozenDocumentHash !==
                documentHash ||
              frozenRevisionId !==
                contractRevisionId
            ) {
              throw new Error(
                "CONTRACT_DOCUMENT_CHANGED"
              );
            }

            const createdSignature =
              await tx.contractSignature.create({
                data: {
                  contractId:
                    contract.id,

                  contractRevisionId,

                  signerRole:
                    "CONTRATADA",

                  method:
                    "INTERNAL_LOGIN",

                  signerName,

                  signerCpfCnpj,

                  signerEmail,

                  signerIp,

                  signerUserAgent,

                  signerUserId:
                    req.user.id,

                  acceptedTermsText,

                  acceptedAt:
                    signedAt,

                  signedAt,

                  documentHash,

                  signatureHash,

                  evidenceJson:
                    JSON.stringify({
                      version: 1,

                      contractId:
                        contract.id,

                      contractNumber:
                        contract.contractNumber,

                      publicToken:
                        contract.publicToken,

                      contractRevisionId,

                      contractRevisionNumber,

                      revisionDocumentHash,

                      signerRole:
                        "CONTRATADA",

                      method:
                        "INTERNAL_LOGIN",

                      signerName,

                      signerCpfCnpj,

                      signerEmail,

                      signerIp,

                      signerUserAgent,

                      signerUserId:
                        req.user.id,

                      internalUserName:
                        req.user.name,

                      internalUserEmail:
                        req.user.email,

                      internalUserRole:
                        req.user.role,

                      acceptedElectronicSignature:
                        true,

                      acceptedTermsText,

                      acceptedAt:
                        signedAt.toISOString(),

                      signedAt:
                        signedAt.toISOString(),

                      documentHash,

                      signatureHash,
                    }),
                },
              });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user.id,

                userName:
                  req.user.name,

                userEmail:
                  req.user.email,

                userRole:
                  req.user.role,

                action:
                  "SIGN_CONTRACT_AS_CONTRACTOR",

                entity:
                  "Contract",

                entityId:
                  String(contract.id),

                description:
                  `Contrato ${contract.contractNumber} assinado eletronicamente pela CONTRATADA.`,

                ipAddress:
                  signerIp,
              },
            });

            return createdSignature;
          }
        );

      return res.status(201).json({
        message:
          "Contrato assinado eletronicamente pela CONTRATADA com sucesso.",

        signature: {
          id:
            signature.id,

          signerRole:
            signature.signerRole,

          contractRevisionId:
            signature.contractRevisionId,

          contractRevisionNumber,

          method:
            signature.method,

          signerName:
            signature.signerName,

          signerCpfCnpj:
            signature.signerCpfCnpj,

          signerEmail:
            signature.signerEmail,

          signerUserId:
            signature.signerUserId,

          signedAt:
            signature.signedAt,

          documentHash:
            signature.documentHash,

          signatureHash:
            signature.signatureHash,
        },
      });
    } catch (error: any) {
      if (
        error?.message ===
        "CONTRACT_NOT_FOUND"
      ) {
        return res.status(404).json({
          message:
            "Contrato não encontrado.",
        });
      }

      if (
        error?.message ===
        "CONTRACT_NOT_AVAILABLE_FOR_CONTRACTOR_SIGNATURE"
      ) {
        return res.status(400).json({
          message:
            "O contrato não está mais disponível para assinatura da CONTRATADA.",
        });
      }

      if (
        error?.message ===
        "CONTRACTOR_ALREADY_SIGNED"
      ) {
        return res.status(400).json({
          message:
            "Este contrato já possui assinatura eletrônica da CONTRATADA.",
        });
      }

      if (
        error?.message ===
        "CONTRACT_DOCUMENT_CHANGED"
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_DOCUMENT_CHANGED",

          message:
            "O conteúdo do contrato foi alterado durante a assinatura. Recarregue o contrato e tente novamente.",
        });
      }

      if (
        error?.message ===
        "CONTRACT_SIGNING_CONTRACT_NOT_FOUND"
      ) {
        return res.status(404).json({
          code:
            "CONTRACT_SIGNING_CONTRACT_NOT_FOUND",

          message:
            "Contrato não encontrado.",
        });
      }

      if (
        error?.message ===
        "CONTRACT_APPROVED_REVISION_REQUIRED"
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_APPROVED_REVISION_REQUIRED",

          message:
            "O contrato deve possuir uma revisão aprovada antes da assinatura.",
        });
      }

      if (
        error?.message ===
        "CONTRACT_MULTIPLE_APPROVED_REVISIONS"
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_MULTIPLE_APPROVED_REVISIONS",

          message:
            "O contrato possui mais de uma revisão aprovada e não pode ser assinado até a inconsistência ser corrigida.",
        });
      }

      if (
        error?.message ===
          "CONTRACT_APPROVED_REVISION_HASH_INVALID" ||
        error?.message ===
          "CONTRACT_APPROVED_REVISION_EMPTY" ||
        error?.message ===
          "CONTRACT_APPROVED_REVISION_CONTENT_CHANGED"
      ) {
        return res.status(409).json({
          code:
            error.message,

          message:
            "A revisão aprovada não possui integridade suficiente para assinatura. Revise o documento antes de prosseguir.",
        });
      }

      if (
        typeof error?.message ===
          "string" &&
        error.message.startsWith(
          "CONTRACT_SIGNING_INVALID_MONEY:"
        )
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_SIGNING_INVALID_MONEY",

          message:
            "O contrato possui dados financeiros inválidos ou incompletos para assinatura.",
        });
      }

      console.error(
        "Erro ao assinar contrato pela CONTRATADA:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao registrar assinatura eletrônica da CONTRATADA.",
      });
    }
  }
);

app.post(
  "/contracts/:id/send",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID do contrato inválido.",
        });
      }

      const contract = await prisma.contract.findUnique({
        where: {
          id,
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          proposal: true,
          signatures: {
            orderBy: {
              signedAt: "asc",
            },
          },
        },
      });

      if (!contract) {
        return res.status(404).json({
          message: "Contrato não encontrado.",
        });
      }

      const contractorSignature =
        contract.signatures.find(
          (signature) =>
            signature.signerRole === "CONTRATADA"
        );

      if (!contractorSignature) {
        return res.status(400).json({
          message:
            "O contrato deve ser assinado eletronicamente pela CONTRATADA antes de ser enviado ao cliente.",
        });
      }

      /*
       * A assinatura da CONTRATADA deve estar vinculada
       * ao snapshot imutável da revisão efetivamente
       * assinada.
       *
       * Em seguida, comparamos o documento vivo atual
       * contra esse snapshot para impedir o envio caso
       * tenha ocorrido alteração posterior à assinatura.
       */
      if (
        !contractorSignature.contractRevisionId
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_SIGNED_REVISION_MISMATCH",

          message:
            "A assinatura da CONTRATADA não está vinculada a uma revisão contratual válida.",
        });
      }

      const frozenSigningDocument =
        await loadFrozenContractSigningDocument(
          {
            prisma,
          },

          contract.id,
          contractorSignature.contractRevisionId
        );

      const signingDocument =
        await resolveContractSigningDocument(
          {
            prisma,
            getCompanySettings,
          },

          contract.id
        );

      const expectedRevisionId =
        frozenSigningDocument.revisionId;

      const expectedDocumentHash =
        frozenSigningDocument.signingDocumentHash;

      /*
       * Quando há snapshot congelado, a própria assinatura
       * também precisa apontar exatamente para ele.
       */
      if (
        contractorSignature.documentHash !==
          frozenSigningDocument.signingDocumentHash
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_SIGNED_DOCUMENT_MISMATCH",

          message:
            "A assinatura da CONTRATADA não corresponde ao snapshot imutável do contrato.",
        });
      }

      if (
        signingDocument.revisionId !==
          expectedRevisionId
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_SIGNED_REVISION_MISMATCH",

          message:
            "A revisão atualmente aprovada não corresponde à revisão assinada pela CONTRATADA. O contrato deve ser assinado novamente antes do envio.",
        });
      }

      if (
        signingDocument.signingDocumentHash !==
          expectedDocumentHash
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_SIGNED_DOCUMENT_MISMATCH",

          message:
            "O conteúdo atual do contrato não corresponde ao documento assinado pela CONTRATADA. O contrato não pode ser enviado.",
        });
      }

      if (!contract.client.email) {
        return res.status(400).json({
          message: "O cliente não possui e-mail cadastrado.",
        });
      }

      if (
        contract.status !== "GERADO" &&
        contract.status !== "ENVIADO" &&
        contract.status !== "AGUARDANDO_ASSINATURA"
      ) {
        return res.status(400).json({
          message: "Este contrato não está disponível para envio.",
        });
      }

      const settings = await getSmtpSettings();
      const transporter = await createTransporterFromSettings();

      const signedSnapshot =
        frozenSigningDocument.snapshot;

      const signedCompany =
        signedSnapshot.company;

      const signedClient =
        signedSnapshot.client;

      const signedProtocol =
        signedSnapshot.protocol;

      const signedService =
        signedSnapshot.service;

      const signedContract =
        signedSnapshot.contract;

      if (!transporter) {
        console.error("SMTP incompleto ao enviar contrato:", {
          contractNumber: contract.contractNumber,
          smtpHost: Boolean(settings.smtpHost),
          smtpPort: settings.smtpPort,
          smtpUser: Boolean(settings.smtpUser),
          smtpPass: Boolean(settings.smtpPass),
          smtpFrom: Boolean(settings.smtpFrom),
        });

        return res.status(500).json({
          message:
            "SMTP não configurado para envio de contrato. Verifique host, porta, usuário, senha SMTP e remetente.",
        });
      }

      const publicUrl = `${process.env.FRONTEND_URL || ""}/contrato/${
        contract.publicToken
      }`;
      const contractValueText = formatCurrencyBRFromCents(
        requireCanonicalCents(
          signedContract.contractValueCents,
          "Valor total do contrato assinado"
        ),
        "Valor total do contrato assinado"
      );

      const html = `
        <div style="font-family:Arial,sans-serif;background:#f4f7f5;padding:24px;">
          <div style="max-width:720px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid #dfe7e2;">
            <div style="background:#0f4f3a;color:#ffffff;padding:24px;">
              <h1 style="margin:0;font-size:24px;">Contrato disponível para assinatura</h1>
              <p style="margin:8px 0 0;">${signedCompany.name || signedCompany.legalName || "AMAZONIKA Engenharia & Meio Ambiente"}</p>
            </div>

            <div style="padding:24px;color:#1f2d26;">
              <p>Prezado(a) ${signedClient.name},</p>

              <p>
                Seu contrato referente ao protocolo <strong>${signedProtocol.protocolNumber}</strong>
                está disponível para conferência e assinatura eletrônica.
              </p>

              <div style="background:#f8fbf9;border:1px solid #dfe7e2;border-radius:14px;padding:16px;margin:18px 0;">
                <p><strong>Contrato:</strong> ${signedContract.contractNumber}</p>
                <p><strong>Serviço:</strong> ${signedService.name}</p>
                <p><strong>Valor:</strong> ${contractValueText}</p>
                <p><strong>Status:</strong> Aguardando assinatura</p>
              </div>

              <p style="text-align:center;margin:28px 0;">
                <a href="${publicUrl}" target="_blank"
                  style="display:inline-block;background:#0f4f3a;color:#ffffff;text-decoration:none;padding:14px 24px;border-radius:999px;font-weight:bold;">
                  Acessar e assinar contrato
                </a>
              </p>

              <p style="font-size:13px;color:#66766e;">
                Caso o botão não funcione, copie e cole este endereço no navegador:<br/>
                ${publicUrl}
              </p>
            </div>
          </div>
        </div>
      `;

      const info = await transporter.sendMail({
        from: settings.smtpFrom,
        to: contract.client.email,
        subject: `Contrato para assinatura — ${signedContract.contractNumber}`,
        html,
        attachments: getEmailImageAttachments(),
      });

      const updated = await prisma.contract.update({
        where: {
          id: contract.id,
        },
        data: {
          status: "AGUARDANDO_ASSINATURA",
          sentToClientAt: new Date(),
        },
      });

      await prisma.protocol.update({
        where: {
          id: contract.protocolId,
        },
        data: {
          status: "AGUARDANDO_ASSINATURA",
        },
      });

      await createProposalHistory({
        protocolId: contract.protocolId,
        proposalId: contract.proposalId || null,
        eventType: "CONTRATO_ENVIADO",
        title: `Contrato ${contract.contractNumber} enviado ao cliente`,
        description: `O contrato foi enviado por e-mail para ${contract.client.email}.`,
        recipient: contract.client.email,
        senderName: req.user?.name || null,
        senderEmail: req.user?.email || null,
        createdById: req.user?.id || null,
        metadata: {
          contractId: contract.id,
          contractNumber: contract.contractNumber,
          messageId: info.messageId,
          accepted: info.accepted,
          rejected: info.rejected,
          publicUrl,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "SEND_CONTRACT_EMAIL",
          entity: "Contract",
          entityId: String(contract.id),
          description: `Contrato ${contract.contractNumber} enviado para ${contract.client.email}.`,
          ipAddress: req.ip,
          metadata: JSON.stringify({
            messageId: info.messageId,
            accepted: info.accepted,
            rejected: info.rejected,
          }),
        },
      });

      return res.json({
        ...updated,
        publicUrl,
        email: {
          messageId: info.messageId,
          accepted: info.accepted,
          rejected: info.rejected,
        },
      });
    } catch (error: any) {
      if (
        error?.message ===
        "CONTRACT_SIGNING_CONTRACT_NOT_FOUND"
      ) {
        return res.status(404).json({
          code:
            "CONTRACT_SIGNING_CONTRACT_NOT_FOUND",

          message:
            "Contrato não encontrado.",
        });
      }

      if (
        error?.message ===
        "CONTRACT_APPROVED_REVISION_REQUIRED"
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_APPROVED_REVISION_REQUIRED",

          message:
            "O contrato deve possuir uma revisão aprovada antes do envio.",
        });
      }

      if (
        error?.message ===
        "CONTRACT_MULTIPLE_APPROVED_REVISIONS"
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_MULTIPLE_APPROVED_REVISIONS",

          message:
            "O contrato possui mais de uma revisão aprovada e não pode ser enviado até a inconsistência ser corrigida.",
        });
      }

      if (
        error?.message ===
          "CONTRACT_APPROVED_REVISION_HASH_INVALID" ||
        error?.message ===
          "CONTRACT_APPROVED_REVISION_EMPTY" ||
        error?.message ===
          "CONTRACT_APPROVED_REVISION_CONTENT_CHANGED"
      ) {
        return res.status(409).json({
          code:
            error.message,

          message:
            "A revisão aprovada não possui integridade suficiente para envio.",
        });
      }

      if (
        typeof error?.message ===
          "string" &&
        error.message.startsWith(
          "CONTRACT_SIGNING_INVALID_MONEY:"
        )
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_SIGNING_INVALID_MONEY",

          message:
            "O contrato possui dados financeiros inválidos ou incompletos para envio.",
        });
      }

      if (
        error?.message ===
        "CONTRACT_SIGNING_SNAPSHOT_NOT_MATERIALIZED"
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_SIGNING_SNAPSHOT_REQUIRED",

          message:
            "O contrato não possui o snapshot imutável obrigatório da assinatura da CONTRATADA.",
        });
      }

      console.error(
        "Erro ao enviar contrato:",
        error
      );

      if (
        error instanceof
        AmbiguousMoneyError
      ) {
        return res.status(409).json({
          code:
            error.code,

          message:
            error.message,
        });
      }

      return res.status(500).json({
        message:
          "Erro ao enviar contrato por e-mail.",
      });
    }
  }
);


app.get("/public/contracts/:token", async (req, res) => {
  try {
    const token = req.params.token;

    const contract = await prisma.contract.findUnique({
      where: {
        publicToken: token,
      },
      include: {
        client: true,
        protocol: {
          include: {
            serviceType: true,
          },
        },
        proposal: {
          include: {
            items: {
              orderBy: {
                sortOrder: "asc",
              },
            },
          },
        },
        paymentSchedule: {
          orderBy: [
            { dueDate: "asc" },
            { installmentNumber: "asc" },
          ],
        },
      },
    });

    if (!contract) {
      return res.status(404).json({
        message: "Contrato não encontrado.",
      });
    }

    if (contract.status === "CANCELADO" || contract.status === "SUBSTITUIDO") {
      return res.status(400).json({
        message: "Este contrato não está mais disponível.",
      });
    }

    /*
     * Antes da assinatura da CONTRATADA, a conferência
     * pública utiliza a revisão aprovada viva.
     *
     * Depois da assinatura da CONTRATADA, o documento
     * público deve reproduzir exclusivamente o snapshot
     * imutável efetivamente assinado.
     */
    const contractorSignature =
      await prisma.contractSignature.findFirst({
        where: {
          contractId:
            contract.id,

          signerRole:
            "CONTRATADA",
        },

        orderBy: {
          signedAt:
            "desc",
        },
      });

    if (contractorSignature) {
      if (
        !contractorSignature.contractRevisionId
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_SIGNED_REVISION_MISMATCH",

          message:
            "A assinatura da CONTRATADA não está vinculada a uma revisão contratual válida.",
        });
      }

      const frozenSigningDocument =
        await loadFrozenContractSigningDocument(
          {
            prisma,
          },

          contract.id,
          contractorSignature.contractRevisionId
        );

      if (
        contractorSignature.documentHash !==
          frozenSigningDocument.signingDocumentHash
      ) {
        return res.status(409).json({
          code:
            "CONTRACT_SIGNED_DOCUMENT_MISMATCH",

          message:
            "A assinatura da CONTRATADA não corresponde ao snapshot imutável do contrato.",
        });
      }

      const signedSnapshot =
        frozenSigningDocument.snapshot;

      const signedContract =
        signedSnapshot.contract;

      const signedRevision =
        signedSnapshot.revision;

      const signedClient =
        signedSnapshot.client;

      const signedProtocol =
        signedSnapshot.protocol;

      const signedService =
        signedSnapshot.service;

      return res.json({
        ...contract,

        contractNumber:
          signedContract.contractNumber,

        title:
          signedContract.title,

        contractValueCents:
          signedContract.contractValueCents,

        entryAmountCents:
          signedContract.entryAmountCents,

        paymentMode:
          signedContract.paymentMode,

        startDate:
          signedContract.startDate,

        deadlineDate:
          signedContract.deadlineDate,

        client: {
          id:
            signedClient.id,

          name:
            signedClient.name,

          cpfCnpj:
            signedClient.cpfCnpj,

          email:
            signedClient.email,

          phone:
            signedClient.phone,
        },

        protocol: {
          id:
            signedProtocol.id,

          protocolNumber:
            signedProtocol.protocolNumber,

          status:
            contract.protocol.status,

          serviceType: {
            id:
              signedService.id,

            name:
              signedService.name,
          },
        },

        paymentSchedule:
          signedSnapshot.paymentSchedule.map(
            (item, index) => ({
              id:
                index + 1,

              contractId:
                signedContract.id,

              type:
                item.type,

              installmentNumber:
                item.installmentNumber,

              totalInstallments:
                item.totalInstallments,

              amountCents:
                item.amountCents,

              dueDate:
                item.dueDate,

              dueDateExtensions:
                [],
            })
          ),

        approvedRevision: {
          id:
            signedRevision.id,

          revisionNumber:
            signedRevision.revisionNumber,

          status:
            signedRevision.status,

          title:
            signedRevision.title,

          approvedAt:
            null,

          revisionDocumentHash:
            frozenSigningDocument.revisionDocumentHash,

          clauses:
            signedRevision.clauses.map(
              (clause, index) => ({
                id:
                  clause.id ??
                  index + 1,

                clauseKey:
                  clause.clauseKey ||
                  "",

                title:
                  clause.title,

                body:
                  clause.body,

                sortOrder:
                  clause.sortOrder,

                source:
                  clause.source,

                required:
                  clause.required,
              })
            ),
        },

        signingDocumentHash:
          frozenSigningDocument.signingDocumentHash,
      });
    }

    const company =
      await getCompanySettings();

    const signingDocument =
      await resolveContractSigningDocument(
        {
          prisma,

          getCompanySettings:
            async () => company,
        },

        contract.id
      );

    return res.json({
      ...contract,

      approvedRevision: {
        id:
          signingDocument.revision.id,

        revisionNumber:
          signingDocument.revision.revisionNumber,

        status:
          signingDocument.revision.status,

        title:
          signingDocument.revision.title,

        approvedAt:
          signingDocument.revision.approvedAt,

        revisionDocumentHash:
          signingDocument.revisionDocumentHash,

        clauses:
          signingDocument.revision.clauses
            .slice()
            .sort(
              (a, b) =>
                a.sortOrder -
                b.sortOrder
            )
            .map(
              (clause) => ({
                id:
                  clause.id,

                clauseKey:
                  clause.clauseKey,

                title:
                  clause.title,

                body:
                  clause.body,

                sortOrder:
                  clause.sortOrder,

                source:
                  clause.source,

                required:
                  clause.required,
              })
            ),
      },

      signingDocumentHash:
        signingDocument.signingDocumentHash,
    });
  } catch (error: any) {
    if (
      error?.message ===
      "CONTRACT_SIGNING_SNAPSHOT_NOT_MATERIALIZED"
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNING_SNAPSHOT_REQUIRED",

        message:
          "O contrato não possui o snapshot imutável obrigatório da assinatura da CONTRATADA.",
      });
    }

    if (
      error?.message ===
      "CONTRACT_SIGNING_CONTRACT_NOT_FOUND"
    ) {
      return res.status(404).json({
        code:
          "CONTRACT_SIGNING_CONTRACT_NOT_FOUND",

        message:
          "Contrato não encontrado.",
      });
    }

    if (
      error?.message ===
      "CONTRACT_APPROVED_REVISION_REQUIRED"
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_APPROVED_REVISION_REQUIRED",

        message:
          "Este contrato ainda não possui uma revisão aprovada para conferência.",
      });
    }

    if (
      error?.message ===
        "CONTRACT_MULTIPLE_APPROVED_REVISIONS" ||
      error?.message ===
        "CONTRACT_APPROVED_REVISION_HASH_INVALID" ||
      error?.message ===
        "CONTRACT_APPROVED_REVISION_EMPTY" ||
      error?.message ===
        "CONTRACT_APPROVED_REVISION_CONTENT_CHANGED"
    ) {
      return res.status(409).json({
        code:
          error.message,

        message:
          "A revisão contratual aprovada possui uma inconsistência de integridade.",
      });
    }

    if (
      typeof error?.message ===
        "string" &&
      error.message.startsWith(
        "CONTRACT_SIGNING_INVALID_MONEY:"
      )
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNING_INVALID_MONEY",

        message:
          "O contrato possui dados financeiros inválidos ou incompletos.",
      });
    }

    console.error(
      "Erro ao carregar contrato público:",
      error
    );

    return res.status(500).json({
      message:
        "Erro ao carregar contrato.",
    });
  }
});


app.post("/public/contracts/:token/signature-otp", async (req, res) => {
  try {
    const token = req.params.token;

    const {
      signerName,
      signerCpfCnpj,
      signerEmail,
    } = req.body || {};

    if (!signerName || !signerCpfCnpj || !signerEmail) {
      return res.status(400).json({
        message:
          "Nome, CPF/CNPJ e e-mail são obrigatórios para envio do código de assinatura.",
      });
    }

    const normalizedEmail =
      String(signerEmail).trim().toLowerCase();

    const contract =
      await prisma.contract.findUnique({
        where: {
          publicToken: token,
        },
        include: {
          client: true,
          signatures: true,
        },
      });

    if (!contract) {
      return res.status(404).json({
        message: "Contrato não encontrado.",
      });
    }

    if (
      contract.status === "ASSINADO" ||
      contract.status === "CANCELADO" ||
      contract.status === "SUBSTITUIDO"
    ) {
      return res.status(400).json({
        message:
          "Este contrato não está disponível para assinatura.",
      });
    }

    const contractorSignature =
      contract.signatures.find(
        (signature) =>
          signature.signerRole === "CONTRATADA"
      );

    if (!contractorSignature) {
      return res.status(400).json({
        message:
          "O contrato ainda não foi assinado pela CONTRATADA.",
      });
    }

    /*
     * Antes de emitir qualquer OTP, validamos primeiro
     * o snapshot imutável efetivamente assinado pela
     * CONTRATADA.
     *
     * Depois, o documento vivo atual é comparado com esse
     * snapshot. Nenhum OTP pode ser criado caso exista
     * divergência posterior à assinatura.
     */
    if (
      !contractorSignature.contractRevisionId
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNED_REVISION_MISMATCH",

        message:
          "A assinatura da CONTRATADA não está vinculada a uma revisão contratual válida.",
      });
    }

    const frozenSigningDocument =
      await loadFrozenContractSigningDocument(
        {
          prisma,
        },

        contract.id,
        contractorSignature.contractRevisionId
      );

    const company =
      await getCompanySettings();

    const signingDocument =
      await resolveContractSigningDocument(
        {
          prisma,

          getCompanySettings:
            async () => company,
        },

        contract.id
      );

    const expectedRevisionId =
      frozenSigningDocument.revisionId;

    const expectedDocumentHash =
      frozenSigningDocument.signingDocumentHash;

    if (
      contractorSignature.documentHash !==
        frozenSigningDocument.signingDocumentHash
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNED_DOCUMENT_MISMATCH",

        message:
          "A assinatura da CONTRATADA não corresponde ao snapshot imutável do contrato.",
      });
    }

    if (
      signingDocument.revisionId !==
        expectedRevisionId
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNED_REVISION_MISMATCH",

        message:
          "A revisão atualmente aprovada não corresponde à revisão assinada pela CONTRATADA. Solicite nova assinatura da CONTRATADA antes de prosseguir.",
      });
    }

    if (
      signingDocument.signingDocumentHash !==
        expectedDocumentHash
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNED_DOCUMENT_MISMATCH",

        message:
          "O conteúdo atual do contrato não corresponde ao documento assinado pela CONTRATADA. Solicite nova assinatura da CONTRATADA antes de prosseguir.",
      });
    }

    const transporter =
      await createTransporterFromSettings();

    if (!transporter) {
      return res.status(500).json({
        message:
          "SMTP não configurado para envio do código de assinatura.",
      });
    }

    const smtpRows =
      await prisma.systemSetting.findMany({
        where: {
          group: "SMTP",
        },
      });

    const smtpSettings =
      Object.fromEntries(
        smtpRows.map((item) => [
          item.key,
          item.value || "",
        ])
      ) as Record<string, string>;

    const smtpFrom =
      smtpSettings.SMTP_FROM ||
      smtpSettings.SMTP_USER ||
      undefined;

    const code =
      generateContractSignatureOtpCode();

    const codeHash =
      hashContractSignatureOtpCode({
        contractId: contract.id,
        signerEmail: normalizedEmail,
        code,
      });

    const now = new Date();

    const expiresAt =
      new Date(
        now.getTime() +
          10 * 60 * 1000
      );

    /*
     * Invalida OTPs anteriores ainda não utilizados
     * para este contrato/e-mail.
     */
    await prisma.contractSignatureOtp.updateMany({
      where: {
        contractId: contract.id,
        signerEmail: normalizedEmail,
        usedAt: null,
      },
      data: {
        usedAt: now,
      },
    });

    await prisma.contractSignatureOtp.create({
      data: {
        contractId:
          contract.id,

        signerName:
          String(signerName).trim(),

        signerCpfCnpj:
          String(signerCpfCnpj).trim(),

        signerEmail:
          normalizedEmail,

        codeHash,

        expiresAt,

        requesterIp:
          getContractSignatureRequestIp(req),

        requesterUserAgent:
          getContractSignatureUserAgent(req),
      },
    });

    const html = `
      <div style="font-family:Arial,sans-serif;background:#f4f7f5;padding:24px;">
        <div style="max-width:680px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid #dfe7e2;">
          <div style="background:#123c32;color:#ffffff;padding:24px;">
            <h1 style="margin:0;font-size:23px;">
              Código de assinatura eletrônica
            </h1>
            <p style="margin:8px 0 0;color:#d8f3e5;">
              SIS Amazonika
            </p>
          </div>

          <div style="padding:24px;color:#1f2937;">
            <p>
              Prezado(a)
              <strong>${escapeHtml(String(signerName))}</strong>,
            </p>

            <p style="line-height:1.65;">
              Use o código abaixo para confirmar a assinatura eletrônica do contrato
              <strong>${escapeHtml(contract.contractNumber)}</strong>.
            </p>

            <div style="
              font-size:34px;
              font-weight:bold;
              letter-spacing:8px;
              text-align:center;
              background:#f8fbf9;
              border:1px solid #dfe7e2;
              border-radius:14px;
              padding:20px;
              margin:24px 0;
              color:#123c32;
            ">
              ${escapeHtml(code)}
            </div>

            <p style="line-height:1.65;">
              O código é válido por 10 minutos.
            </p>

            <p style="font-size:13px;color:#64748b;">
              Caso você não tenha solicitado este código, desconsidere esta mensagem.
            </p>
          </div>
        </div>
      </div>
    `;

    const info =
      await transporter.sendMail({
        from:
          smtpFrom,
        to:
          normalizedEmail,
        subject:
          `Código de assinatura — ${contract.contractNumber}`,
        html,
      });

    await prisma.auditLog.create({
      data: {
        userId:
          null,

        userName:
          "SIS Amazonika",

        userEmail:
          null,

        userRole:
          "SYSTEM",

        action:
          "CONTRACT_SIGNATURE_OTP_SENT",

        entity:
          "Contract",

        entityId:
          String(contract.id),

        description:
          `Código de assinatura eletrônica enviado para ${normalizedEmail}.`,

        ipAddress:
          getContractSignatureRequestIp(req),

        metadata:
          JSON.stringify({
            contractId:
              contract.id,

            contractNumber:
              contract.contractNumber,

            signerEmail:
              normalizedEmail,

            expiresAt:
              expiresAt.toISOString(),

            messageId:
              info.messageId,

            accepted:
              info.accepted,

            rejected:
              info.rejected,
          }),
      },
    });

    return res.json({
      message:
        "Código de assinatura enviado para o e-mail informado.",

      expiresAt:
        expiresAt.toISOString(),
    });
  } catch (error: any) {
    if (
      error?.message ===
      "CONTRACT_SIGNING_CONTRACT_NOT_FOUND"
    ) {
      return res.status(404).json({
        code:
          "CONTRACT_SIGNING_CONTRACT_NOT_FOUND",

        message:
          "Contrato não encontrado.",
      });
    }

    if (
      error?.message ===
      "CONTRACT_APPROVED_REVISION_REQUIRED"
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_APPROVED_REVISION_REQUIRED",

        message:
          "O contrato deve possuir uma revisão aprovada antes da emissão do código de assinatura.",
      });
    }

    if (
      error?.message ===
        "CONTRACT_MULTIPLE_APPROVED_REVISIONS" ||
      error?.message ===
        "CONTRACT_APPROVED_REVISION_HASH_INVALID" ||
      error?.message ===
        "CONTRACT_APPROVED_REVISION_EMPTY" ||
      error?.message ===
        "CONTRACT_APPROVED_REVISION_CONTENT_CHANGED"
    ) {
      return res.status(409).json({
        code:
          error.message,

        message:
          "A revisão aprovada possui uma inconsistência de integridade e não pode receber código de assinatura.",
      });
    }

    if (
      typeof error?.message ===
        "string" &&
      error.message.startsWith(
        "CONTRACT_SIGNING_INVALID_MONEY:"
      )
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNING_INVALID_MONEY",

        message:
          "O contrato possui dados financeiros inválidos ou incompletos para assinatura.",
      });
    }

    if (
      error?.message ===
      "CONTRACT_SIGNING_SNAPSHOT_NOT_MATERIALIZED"
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNING_SNAPSHOT_REQUIRED",

        message:
          "O contrato não possui o snapshot imutável obrigatório da assinatura da CONTRATADA.",
      });
    }

    console.error(
      "Erro ao enviar OTP de assinatura:",
      error
    );

    return res.status(500).json({
      message:
        "Erro ao enviar código de assinatura.",
    });
  }
});

app.post("/public/contracts/:token/sign", async (req, res) => {
  try {
    const token =
      String(req.params.token || "").trim();

    const {
      signerName,
      signerCpfCnpj,
      signerEmail,
      otpCode,
      acceptedElectronicSignature,
    } = req.body || {};

    /*
     * =====================================================
     * VALIDAÇÃO INICIAL
     * =====================================================
     */

    if (
      !signerName ||
      !signerCpfCnpj ||
      !signerEmail ||
      !otpCode
    ) {
      return res.status(400).json({
        message:
          "Nome, CPF/CNPJ, e-mail e código de assinatura são obrigatórios.",
      });
    }

    if (acceptedElectronicSignature !== true) {
      return res.status(400).json({
        message:
          "É necessário declarar expressamente o aceite da assinatura eletrônica.",
      });
    }

    const normalizedSignerName =
      String(signerName).trim();

    const normalizedSignerCpfCnpj =
      String(signerCpfCnpj).trim();

    const normalizedSignerEmail =
      String(signerEmail)
        .trim()
        .toLowerCase();

    const normalizedOtpCode =
      String(otpCode)
        .replace(/\D/g, "")
        .trim();

    if (!/^\d{6}$/.test(normalizedOtpCode)) {
      return res.status(400).json({
        message:
          "O código de assinatura deve possuir 6 dígitos.",
      });
    }

    /*
     * =====================================================
     * CONTRATO
     * =====================================================
     */

    const contract =
      await prisma.contract.findUnique({
        where: {
          publicToken:
            token,
        },
        include: {
          client:
            true,

          protocol:
            true,

          proposal:
            true,

          signatures:
            true,
        },
      });

    if (!contract) {
      return res.status(404).json({
        message:
          "Contrato não encontrado.",
      });
    }

    if (
      contract.status !== "AGUARDANDO_ASSINATURA" &&
      contract.status !== "ENVIADO" &&
      contract.status !== "GERADO"
    ) {
      return res.status(400).json({
        message:
          contract.status === "ASSINADO"
            ? "Este contrato já foi assinado."
            : "Este contrato não está disponível para assinatura.",
      });
    }

    const contractorSignature =
      contract.signatures.find(
        (signature) =>
          signature.signerRole === "CONTRATADA"
      );

    if (!contractorSignature) {
      return res.status(400).json({
        message:
          "O contrato ainda não foi assinado pela CONTRATADA.",
      });
    }

    /*
     * =====================================================
     * OTP MAIS RECENTE AINDA NÃO UTILIZADO
     * =====================================================
     */

    const otp =
      await prisma.contractSignatureOtp.findFirst({
        where: {
          contractId:
            contract.id,

          signerEmail:
            normalizedSignerEmail,

          usedAt:
            null,
        },

        orderBy: {
          createdAt:
            "desc",
        },
      });

    if (!otp) {
      return res.status(400).json({
        message:
          "Código de assinatura não encontrado. Solicite um novo código.",
      });
    }

    /*
     * O OTP também preserva os dados declarados quando
     * o código foi solicitado. Eles não podem ser alterados
     * silenciosamente no momento da assinatura.
     */

    if (
      otp.signerName &&
      otp.signerName.trim() !== normalizedSignerName
    ) {
      return res.status(400).json({
        message:
          "O nome do assinante não corresponde aos dados utilizados para solicitar o código.",
      });
    }

    if (
      otp.signerCpfCnpj &&
      otp.signerCpfCnpj.trim() !== normalizedSignerCpfCnpj
    ) {
      return res.status(400).json({
        message:
          "O CPF/CNPJ do assinante não corresponde aos dados utilizados para solicitar o código.",
      });
    }

    /*
     * =====================================================
     * LIMITE DE TENTATIVAS
     * =====================================================
     */

    if (otp.attempts >= 5) {
      if (!otp.usedAt) {
        await prisma.contractSignatureOtp.update({
          where: {
            id:
              otp.id,
          },

          data: {
            usedAt:
              new Date(),
          },
        });
      }

      return res.status(429).json({
        message:
          "Número máximo de tentativas excedido. Solicite um novo código de assinatura.",
      });
    }

    /*
     * =====================================================
     * EXPIRAÇÃO
     * =====================================================
     */

    if (
      otp.expiresAt.getTime() <
      Date.now()
    ) {
      await prisma.contractSignatureOtp.update({
        where: {
          id:
            otp.id,
        },

        data: {
          usedAt:
            new Date(),
        },
      });

      return res.status(400).json({
        message:
          "Código de assinatura expirado. Solicite um novo código.",
      });
    }

    /*
     * =====================================================
     * VALIDAÇÃO CRIPTOGRÁFICA DO OTP
     * =====================================================
     */

    const informedCodeHash =
      hashContractSignatureOtpCode({
        contractId:
          contract.id,

        signerEmail:
          normalizedSignerEmail,

        code:
          normalizedOtpCode,
      });

    if (
      informedCodeHash !==
      otp.codeHash
    ) {
      const updatedOtp =
        await prisma.contractSignatureOtp.update({
          where: {
            id:
              otp.id,
          },

          data: {
            attempts: {
              increment:
                1,
            },
          },
        });

      const remainingAttempts =
        Math.max(
          0,
          5 -
            updatedOtp.attempts
        );

      return res.status(400).json({
        message:
          remainingAttempts > 0
            ? `Código de assinatura inválido. Restam ${remainingAttempts} tentativa(s).`
            : "Código de assinatura inválido. Solicite um novo código.",
      });
    }

    /*
     * =====================================================
     * EVIDÊNCIAS DA ASSINATURA
     * =====================================================
     */

    const signedAt =
      new Date();

    const signerIp =
      getContractSignatureRequestIp(
        req
      );

    const signerUserAgent =
      getContractSignatureUserAgent(
        req
      );

    /*
     * O CONTRATANTE deve assinar exatamente o mesmo
     * documento imutável já assinado pela CONTRATADA.
     *
     * O snapshot congelado é a referência documental
     * primária. O estado vivo é resolvido apenas para
     * detectar alterações posteriores.
     */
    if (
      !contractorSignature.contractRevisionId
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNED_REVISION_MISMATCH",

        message:
          "A assinatura da CONTRATADA não está vinculada a uma revisão contratual válida.",
      });
    }

    const frozenSigningDocument =
      await loadFrozenContractSigningDocument(
        {
          prisma,
        },

        contract.id,
        contractorSignature.contractRevisionId
      );

    const company =
      await getCompanySettings();

    const signingDocument =
      await resolveContractSigningDocument(
        {
          prisma,

          getCompanySettings:
            async () => company,
        },

        contract.id
      );

    const expectedRevisionId =
      frozenSigningDocument.revisionId;

    const expectedDocumentHash =
      frozenSigningDocument.signingDocumentHash;

    if (
      contractorSignature.documentHash !==
        frozenSigningDocument.signingDocumentHash
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNED_DOCUMENT_MISMATCH",

        message:
          "A assinatura da CONTRATADA não corresponde ao snapshot imutável do contrato.",
      });
    }

    if (
      signingDocument.revisionId !==
        expectedRevisionId
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNED_REVISION_MISMATCH",

        message:
          "A revisão atualmente aprovada não corresponde à revisão assinada pela CONTRATADA.",
      });
    }

    if (
      signingDocument.signingDocumentHash !==
        expectedDocumentHash
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNED_DOCUMENT_MISMATCH",

        message:
          "O conteúdo atual do contrato não corresponde ao documento assinado pela CONTRATADA.",
      });
    }

    const documentHash =
      expectedDocumentHash;

    const contractRevisionId =
      expectedRevisionId;

    const contractRevisionNumber =
      frozenSigningDocument.revisionNumber;

    const revisionDocumentHash =
      frozenSigningDocument.revisionDocumentHash;

    const signatureHash =
      createContractSignatureHash({
        contractId:
          contract.id,

        signerRole:
          "CONTRATANTE",

        signerName:
          normalizedSignerName,

        signerCpfCnpj:
          normalizedSignerCpfCnpj,

        signerEmail:
          normalizedSignerEmail,

        signedAt,

        documentHash,

        ip:
          signerIp,

        userAgent:
          signerUserAgent,
      });

    const acceptedTermsText =
      "Declaro que li integralmente o contrato, compreendi e aceito seus termos e condições e manifesto minha vontade de assiná-lo eletronicamente, utilizando o código de confirmação enviado ao e-mail informado.";

    /*
     * =====================================================
     * GRAVAÇÃO ATÔMICA
     * =====================================================
     *
     * Ou todas as evidências são persistidas,
     * ou nenhuma delas é considerada concluída.
     */

    const result =
      await prisma.$transaction(
        async (tx) => {
          /*
           * Revalidação dentro da transação.
           * Evita assinatura concorrente do mesmo contrato.
           */
          const currentContract =
            await tx.contract.findUnique({
              where: {
                id:
                  contract.id,
              },
            });

          if (!currentContract) {
            throw new Error(
              "CONTRACT_NOT_FOUND"
            );
          }

          if (
            currentContract.status !== "AGUARDANDO_ASSINATURA" &&
            currentContract.status !== "ENVIADO" &&
            currentContract.status !== "GERADO"
          ) {
            throw new Error(
              "CONTRACT_ALREADY_SIGNED_OR_UNAVAILABLE"
            );
          }

          const currentContractorSignature =
            await tx.contractSignature.findFirst({
              where: {
                contractId:
                  currentContract.id,

                signerRole:
                  "CONTRATADA",
              },

              orderBy: {
                signedAt:
                  "desc",
              },
            });

          if (!currentContractorSignature) {
            throw new Error(
              "CONTRACTOR_SIGNATURE_REQUIRED"
            );
          }

          if (
            !currentContractorSignature.contractRevisionId
          ) {
            throw new Error(
              "CONTRACT_SIGNED_REVISION_MISMATCH"
            );
          }

          const currentFrozenSigningDocument =
            await loadFrozenContractSigningDocument(
              {
                prisma:
                  tx,
              },

              currentContract.id,
              currentContractorSignature
                .contractRevisionId
            );

          const currentExpectedRevisionId =
            currentFrozenSigningDocument.revisionId;

          const currentExpectedDocumentHash =
            currentFrozenSigningDocument.signingDocumentHash;

          /*
           * O documento congelado não pode mudar entre
           * a validação externa e a gravação final.
           */
          if (
            currentExpectedRevisionId !==
              contractRevisionId
          ) {
            throw new Error(
              "CONTRACT_SIGNED_REVISION_MISMATCH"
            );
          }

          if (
            currentExpectedDocumentHash !==
              documentHash
          ) {
            throw new Error(
              "CONTRACT_SIGNED_DOCUMENT_MISMATCH"
            );
          }

          if (
            currentContractorSignature
              .contractRevisionId !==
                contractRevisionId ||
            currentContractorSignature
              .documentHash !==
                documentHash
          ) {
            throw new Error(
              "CONTRACTOR_SIGNATURE_DOCUMENT_MISMATCH"
            );
          }

          const currentSigningDocument =
            await resolveContractSigningDocument(
              {
                prisma:
                  tx,

                getCompanySettings:
                  async () =>
                    company,
              },

              currentContract.id
            );

          /*
           * O estado vivo ainda precisa corresponder ao
           * snapshot congelado até a assinatura final.
           */
          if (
            currentSigningDocument.revisionId !==
              contractRevisionId
          ) {
            throw new Error(
              "CONTRACT_SIGNED_REVISION_MISMATCH"
            );
          }

          if (
            currentSigningDocument.signingDocumentHash !==
              documentHash
          ) {
            throw new Error(
              "CONTRACT_SIGNED_DOCUMENT_MISMATCH"
            );
          }

          const currentOtp =
            await tx.contractSignatureOtp.findUnique({
              where: {
                id:
                  otp.id,
              },
            });

          if (
            !currentOtp ||
            currentOtp.usedAt ||
            currentOtp.verifiedAt
          ) {
            throw new Error(
              "OTP_ALREADY_USED"
            );
          }

          if (
            currentOtp.expiresAt.getTime() <
            Date.now()
          ) {
            throw new Error(
              "OTP_EXPIRED"
            );
          }

          const signature =
            await tx.contractSignature.create({
              data: {
                contractId:
                  contract.id,

                contractRevisionId,

                signerRole:
                  "CONTRATANTE",

                method:
                  "OTP_EMAIL",

                signerName:
                  normalizedSignerName,

                signerCpfCnpj:
                  normalizedSignerCpfCnpj,

                signerEmail:
                  normalizedSignerEmail,

                signerIp,

                signerUserAgent,

                signerUserId:
                  null,

                acceptedTermsText,

                acceptedAt:
                  signedAt,

                signedAt,

                documentHash,

                signatureHash,

                evidenceJson:
                  JSON.stringify({
                    version:
                      1,

                    contractId:
                      contract.id,

                    contractNumber:
                      contract.contractNumber,

                    publicToken:
                      contract.publicToken,

                    contractRevisionId,

                    contractRevisionNumber,

                    revisionDocumentHash,

                    signerRole:
                      "CONTRATANTE",

                    method:
                      "OTP_EMAIL",

                    signerName:
                      normalizedSignerName,

                    signerCpfCnpj:
                      normalizedSignerCpfCnpj,

                    signerEmail:
                      normalizedSignerEmail,

                    signerIp,

                    signerUserAgent,

                    acceptedElectronicSignature:
                      true,

                    acceptedTermsText,

                    acceptedAt:
                      signedAt.toISOString(),

                    signedAt:
                      signedAt.toISOString(),

                    documentHash,

                    signatureHash,

                    otpId:
                      otp.id,

                    otpRequestedAt:
                      otp.createdAt.toISOString(),

                    otpExpiresAt:
                      otp.expiresAt.toISOString(),

                    otpVerifiedAt:
                      signedAt.toISOString(),
                  }),
              },
            });

          const signedContract =
            await tx.contract.update({
              where: {
                id:
                  contract.id,
              },

              data: {
                status:
                  "ASSINADO",

                signedAt,

                signerName:
                  normalizedSignerName,

                signerCpfCnpj:
                  normalizedSignerCpfCnpj,

                signerEmail:
                  normalizedSignerEmail,

                signerIp,

                signerUserAgent,
              },
            });

          await tx.contractSignatureOtp.update({
            where: {
              id:
                otp.id,
            },

            data: {
              verifiedAt:
                signedAt,

              usedAt:
                signedAt,
            },
          });

          await tx.protocol.update({
            where: {
              id:
                contract.protocolId,
            },

            data: {
              status:
                "CONTRATO_ASSINADO",
            },
          });

          await tx.auditLog.create({
            data: {
              userId:
                null,

              userName:
                normalizedSignerName,

              userEmail:
                normalizedSignerEmail,

              userRole:
                "CLIENTE",

              action:
                "CONTRACT_SIGNED_WITH_OTP",

              entity:
                "Contract",

              entityId:
                String(
                  contract.id
                ),

              description:
                `Contrato ${contract.contractNumber} assinado eletronicamente pelo contratante com validação OTP.`,

              ipAddress:
                signerIp,

              metadata:
                JSON.stringify({
                  contractId:
                    contract.id,

                  contractNumber:
                    contract.contractNumber,

                  contractSignatureId:
                    signature.id,

                  signerRole:
                    "CONTRATANTE",

                  method:
                    "OTP_EMAIL",

                  signerName:
                    normalizedSignerName,

                  signerCpfCnpj:
                    normalizedSignerCpfCnpj,

                  signerEmail:
                    normalizedSignerEmail,

                  signerIp,

                  signerUserAgent,

                  signedAt:
                    signedAt.toISOString(),

                  documentHash,

                  signatureHash,

                  otpId:
                    otp.id,
                }),
            },
          });

          return {
            signedContract,
            signature,
          };
        }
      );

    /*
     * =====================================================
     * PDF FINAL ASSINADO
     * =====================================================
     *
     * A assinatura já foi concluída e persistida de forma
     * atômica. A geração do PDF ocorre somente após o commit
     * da transação.
     *
     * Eventual falha na geração do arquivo não invalida nem
     * desfaz as assinaturas eletrônicas já registradas.
     */

    let signedPdf:
      | {
          fileName: string;
          filePath: string;
          publicPath: string;
        }
      | null = null;

    try {
      signedPdf =
        await generateSignedContractPdf(
          contract.id
        );

      console.log(
        `PDF final do contrato ${contract.contractNumber} gerado automaticamente: ${signedPdf.publicPath}`
      );
    } catch (pdfError) {
      console.error(
        `Contrato ${contract.contractNumber} foi assinado, mas houve falha ao gerar o PDF final:`,
        pdfError
      );
    }

    /*
     * =====================================================
     * ENVIO AUTOMÁTICO DO CONTRATO ASSINADO
     * =====================================================
     *
     * O PDF final somente é enviado depois de ter sido
     * gerado com sucesso.
     *
     * Falha no envio não invalida a assinatura eletrônica
     * nem remove o PDF já gerado.
     */

    let signedPdfEmail:
      | {
          messageId: string;
          accepted: any;
          rejected: any;
        }
      | null = null;

    if (signedPdf) {
      try {
        const emailSettings =
          await getSmtpSettings();

        const emailTransporter =
          await createTransporterFromSettings();

        const signedEmailSnapshot =
          frozenSigningDocument.snapshot;

        const signedEmailCompany =
          signedEmailSnapshot.company;

        const signedEmailContract =
          signedEmailSnapshot.contract;

        const signedEmailProtocol =
          signedEmailSnapshot.protocol;

        if (!emailTransporter) {
          throw new Error(
            "SMTP_NOT_CONFIGURED_FOR_SIGNED_CONTRACT"
          );
        }

        /*
         * Utilizamos prioritariamente o e-mail validado
         * pelo OTP. Como fallback, usamos o cadastro
         * original do cliente.
         */
        const signedContractRecipient =
          normalizedSignerEmail ||
          contract.client.email;

        if (!signedContractRecipient) {
          throw new Error(
            "SIGNED_CONTRACT_RECIPIENT_NOT_FOUND"
          );
        }

        const signedContractEmailHtml = `
          <div style="
            font-family:Arial,sans-serif;
            background:#f4f7f5;
            padding:24px;
          ">
            <div style="
              max-width:720px;
              margin:0 auto;
              background:#ffffff;
              border-radius:18px;
              overflow:hidden;
              border:1px solid #dfe7e2;
            ">

              <div style="
                background:#0f4f3a;
                color:#ffffff;
                padding:24px;
              ">
                <h1 style="
                  margin:0;
                  font-size:24px;
                ">
                  Contrato assinado com sucesso
                </h1>

                <p style="
                  margin:8px 0 0;
                ">
                  ${
                    signedEmailCompany.name ||
                    signedEmailCompany.legalName ||
                    "AMAZONIKA ENGENHARIA"
                  }
                </p>
              </div>

              <div style="
                padding:24px;
                color:#1f2d26;
              ">

                <p>
                  Prezado(a) ${normalizedSignerName},
                </p>

                <p>
                  O contrato
                  <strong>${signedEmailContract.contractNumber}</strong>
                  foi assinado eletronicamente com sucesso.
                </p>

                <div style="
                  background:#f8fbf9;
                  border:1px solid #dfe7e2;
                  border-radius:14px;
                  padding:16px;
                  margin:18px 0;
                ">

                  <p>
                    <strong>Contrato:</strong>
                    ${signedEmailContract.contractNumber}
                  </p>

                  <p>
                    <strong>Protocolo:</strong>
                    ${signedEmailProtocol.protocolNumber}
                  </p>

                  <p>
                    <strong>Contratante:</strong>
                    ${normalizedSignerName}
                  </p>

                  <p>
                    <strong>Status:</strong>
                    Assinado eletronicamente
                  </p>

                </div>

                <p>
                  O documento contratual completo,
                  acompanhado do certificado das
                  assinaturas eletrônicas e dos
                  identificadores de integridade,
                  segue anexo a este e-mail em
                  formato PDF.
                </p>

                <p>
                  Recomendamos manter este documento
                  para seus registros.
                </p>

                <p style="
                  margin-top:28px;
                ">
                  Atenciosamente,<br/>
                  <strong>
                    ${
                      signedEmailCompany.name ||
                      signedEmailCompany.legalName ||
                      "AMAZONIKA ENGENHARIA"
                    }
                  </strong>
                </p>

              </div>
            </div>
          </div>
        `;

        const signedContractEmailInfo =
          await emailTransporter.sendMail({
            from:
              emailSettings.smtpFrom,

            to:
              signedContractRecipient,

            subject:
              `Contrato assinado — ${signedEmailContract.contractNumber}`,

            html:
              signedContractEmailHtml,

            attachments: [
              ...getEmailImageAttachments(),

              {
                filename:
                  signedPdf.fileName,

                path:
                  signedPdf.filePath,

                contentType:
                  "application/pdf",
              },
            ],
          });

        signedPdfEmail = {
          messageId:
            signedContractEmailInfo.messageId,

          accepted:
            signedContractEmailInfo.accepted,

          rejected:
            signedContractEmailInfo.rejected,
        };

        console.log(
          `PDF final do contrato ${contract.contractNumber} enviado automaticamente para ${signedContractRecipient}. Message-ID: ${signedContractEmailInfo.messageId}`
        );

        /*
         * Auditoria independente do envio.
         */
        await prisma.auditLog.create({
          data: {
            userId:
              null,

            userName:
              normalizedSignerName,

            userEmail:
              normalizedSignerEmail,

            userRole:
              "CLIENTE",

            action:
              "SEND_SIGNED_CONTRACT_EMAIL",

            entity:
              "Contract",

            entityId:
              String(contract.id),

            description:
              `PDF final do contrato ${contract.contractNumber} enviado para ${signedContractRecipient}.`,

            ipAddress:
              signerIp,

            metadata:
              JSON.stringify({
                contractId:
                  contract.id,

                contractNumber:
                  contract.contractNumber,

                recipient:
                  signedContractRecipient,

                signedPdfPath:
                  signedPdf.publicPath,

                messageId:
                  signedContractEmailInfo.messageId,

                accepted:
                  signedContractEmailInfo.accepted,

                rejected:
                  signedContractEmailInfo.rejected,

                sentAt:
                  new Date().toISOString(),
              }),
          },
        });

      } catch (signedContractEmailError) {
        console.error(
          `Contrato ${contract.contractNumber} foi assinado e o PDF final foi gerado, mas houve falha no envio automático por e-mail:`,
          signedContractEmailError
        );
      }
    }

    /*
     * =====================================================
     * HISTÓRICO FUNCIONAL
     * =====================================================
     *
     * Não interfere na validade da gravação principal.
     */

    try {
      await createProposalHistory({
        protocolId:
          contract.protocolId,

        proposalId:
          contract.proposalId ||
          null,

        eventType:
          "CONTRATO_ASSINADO",

        title:
          `Contrato ${contract.contractNumber} assinado pelo cliente`,

        description:
          `Contrato assinado eletronicamente por ${normalizedSignerName}, com confirmação por código enviado ao e-mail informado.`,

        recipient:
          contract.client.email ||
          null,

        senderName:
          normalizedSignerName,

        senderEmail:
          normalizedSignerEmail,

        metadata: {
          contractId:
            contract.id,

          contractNumber:
            contract.contractNumber,

          contractSignatureId:
            result.signature.id,

          signerRole:
            "CONTRATANTE",

          method:
            "OTP_EMAIL",

          signerName:
            normalizedSignerName,

          signerCpfCnpj:
            normalizedSignerCpfCnpj,

          signerEmail:
            normalizedSignerEmail,

          signedAt:
            signedAt.toISOString(),

          documentHash,

          signatureHash,

          ip:
            signerIp,

          userAgent:
            signerUserAgent,
        },
      });
    } catch (historyError) {
      console.error(
        "Contrato assinado, mas houve falha ao registrar ProposalHistory:",
        historyError
      );
    }

    return res.json({
      ...result.signedContract,

      electronicSignature: {
        id:
          result.signature.id,

        signerRole:
          result.signature.signerRole,

        contractRevisionId:
          result.signature.contractRevisionId,

        contractRevisionNumber,

        method:
          result.signature.method,

        signerName:
          result.signature.signerName,

        signerCpfCnpj:
          result.signature.signerCpfCnpj,

        signerEmail:
          result.signature.signerEmail,

        signedAt:
          result.signature.signedAt,

        documentHash:
          result.signature.documentHash,

        signatureHash:
          result.signature.signatureHash,
      },
    });
  } catch (error: any) {
    if (
      error?.message ===
      "CONTRACT_SIGNING_SNAPSHOT_NOT_MATERIALIZED"
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNING_SNAPSHOT_REQUIRED",

        message:
          "O contrato não possui o snapshot imutável obrigatório da assinatura da CONTRATADA.",
      });
    }

    console.error(
      "Erro ao assinar contrato:",
      error
    );

    if (
      error?.message ===
      "CONTRACT_ALREADY_SIGNED_OR_UNAVAILABLE"
    ) {
      return res.status(409).json({
        message:
          "Este contrato já foi assinado ou não está mais disponível para assinatura.",
      });
    }

    if (
      error?.message ===
      "OTP_ALREADY_USED"
    ) {
      return res.status(409).json({
        message:
          "Este código de assinatura já foi utilizado. Solicite um novo código.",
      });
    }

    if (
      error?.message ===
      "OTP_EXPIRED"
    ) {
      return res.status(400).json({
        message:
          "Código de assinatura expirado. Solicite um novo código.",
      });
    }

    if (
      error?.message ===
      "CONTRACT_NOT_FOUND"
    ) {
      return res.status(404).json({
        message:
          "Contrato não encontrado.",
      });
    }

    if (
      error?.message ===
        "CONTRACT_SIGNED_REVISION_MISMATCH" ||
      error?.message ===
        "CONTRACT_SIGNED_DOCUMENT_MISMATCH" ||
      error?.message ===
        "CONTRACTOR_SIGNATURE_DOCUMENT_MISMATCH"
    ) {
      return res.status(409).json({
        code:
          error.message,

        message:
          "O documento atualmente disponível não corresponde ao documento assinado pela CONTRATADA.",
      });
    }

    if (
      error?.message ===
      "CONTRACTOR_SIGNATURE_REQUIRED"
    ) {
      return res.status(409).json({
        code:
          "CONTRACTOR_SIGNATURE_REQUIRED",

        message:
          "O contrato deve possuir assinatura válida da CONTRATADA antes da assinatura do CONTRATANTE.",
      });
    }

    if (
      error?.message ===
      "CONTRACT_APPROVED_REVISION_REQUIRED"
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_APPROVED_REVISION_REQUIRED",

        message:
          "O contrato deve possuir uma revisão aprovada antes da assinatura.",
      });
    }

    if (
      error?.message ===
        "CONTRACT_MULTIPLE_APPROVED_REVISIONS" ||
      error?.message ===
        "CONTRACT_APPROVED_REVISION_HASH_INVALID" ||
      error?.message ===
        "CONTRACT_APPROVED_REVISION_EMPTY" ||
      error?.message ===
        "CONTRACT_APPROVED_REVISION_CONTENT_CHANGED"
    ) {
      return res.status(409).json({
        code:
          error.message,

        message:
          "A revisão aprovada não possui integridade suficiente para assinatura.",
      });
    }

    if (
      typeof error?.message ===
        "string" &&
      error.message.startsWith(
        "CONTRACT_SIGNING_INVALID_MONEY:"
      )
    ) {
      return res.status(409).json({
        code:
          "CONTRACT_SIGNING_INVALID_MONEY",

        message:
          "O contrato possui dados financeiros inválidos ou incompletos para assinatura.",
      });
    }

    return res.status(500).json({
      message:
        "Erro ao assinar contrato.",
    });
  }
});


app.get(
  "/protocols/:id/proposal-history",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const protocolId = Number(req.params.id);

      if (!protocolId) {
        return res.status(400).json({
          message: "ID do protocolo inválido.",
        });
      }

      const history = await prisma.proposalHistory.findMany({
        where: {
          protocolId,
        },
        orderBy: {
          createdAt: "desc",
        },
      });

      return res.json(history);
    } catch (error) {
      console.error("Erro ao carregar histórico de propostas:", error);

      return res.status(500).json({
        message: "Erro ao carregar histórico de propostas.",
      });
    }
  }
);

app.post(
  "/proposals/:id/send-email",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const proposalId = Number(req.params.id);

      if (!proposalId) {
        return res.status(400).json({
          message: "ID da proposta inválido.",
        });
      }

      const proposal = await prisma.proposal.findUnique({
        where: {
          id: proposalId,
        },
        include: {
          client: true,
          protocol: {
            include: {
              client: true,
              serviceType: true,
            },
          },
          items: {
            orderBy: {
              sortOrder: "asc",
            },
          },
        },
      });

      if (!proposal) {
        return res.status(404).json({
          message: "Proposta não encontrada.",
        });
      }

      const clientEmail =
        proposal.client?.email || proposal.protocol?.client?.email || "";

      if (!clientEmail) {
        return res.status(400).json({
          message: "O cliente não possui e-mail cadastrado.",
        });
      }

      const settings = await getSmtpSettings();
      const company = await getCompanySettings();
      const transporter = await createTransporterFromSettings();

      if (!transporter) {
        throw new Error(
          "SMTP não configurado para envio de proposta. Verifique host, porta, usuário, senha SMTP e remetente em Configurações > SMTP."
        );
      }

      const publicBaseUrl =
        process.env.PUBLIC_APP_URL ||
        process.env.FRONTEND_URL ||
        "http://localhost:5173";

      const proposalUrl = `${publicBaseUrl}/proposta/${proposal.publicToken}`;

      const totalAmountText = formatCurrencyBRFromCents(
        requireCanonicalCents(
          proposal.totalAmountCents,
          "Valor total da proposta"
        ),
        "Valor total da proposta"
      );
      const entryAmountText = formatCurrencyBRFromCents(
        requireCanonicalCents(
          proposal.entryAmountCents,
          "Entrada da proposta"
        ),
        "Entrada da proposta"
      );

      const itemsHtml = (proposal.items || [])
        .map((item) => {
          const itemMoney = validateProposalItemCents({
            unitAmountCents: item.unitAmountCents,
            totalAmountCents: item.totalAmountCents,
            quantity: item.quantity,
          });
          return `
            <tr>
              <td style="padding:10px 12px; border-bottom:1px solid #e5ebe7;">
                <strong>${item.serviceName}</strong>
                ${
                  item.description
                    ? `<br><span style="font-size:13px; color:#64748b;">${item.description}</span>`
                    : ""
                }
              </td>
              <td style="padding:10px 12px; border-bottom:1px solid #e5ebe7; text-align:center;">
                ${item.quantity}
              </td>
              <td style="padding:10px 12px; border-bottom:1px solid #e5ebe7; text-align:right;">
                ${formatCurrencyBRFromCents(
                  itemMoney.unitAmountCents,
                  "Valor unitário do item da proposta"
                )}
              </td>
              <td style="padding:10px 12px; border-bottom:1px solid #e5ebe7; text-align:right;">
                <strong>${formatCurrencyBRFromCents(
                  itemMoney.totalAmountCents,
                  "Valor total do item da proposta"
                )}</strong>
              </td>
            </tr>
          `;
        })
        .join("");

      const paymentLabel =
        proposal.paymentMode === "A_VISTA"
          ? "À vista"
          : proposal.paymentMode === "PARCELADO"
          ? "Parcelado"
          : "Entrada + parcelas";

      const html = `
        <div style="font-family:Arial, sans-serif; background:#f4f7f5; padding:24px;">
          <div style="max-width:760px; margin:0 auto; background:#ffffff; border-radius:20px; overflow:hidden; border:1px solid #dbe7df;">
            <div style="background:#123c32; padding:24px; color:#ffffff;">
              <h1 style="margin:0; font-size:24px;">Proposta Comercial</h1>
              <p style="margin:8px 0 0; color:#d8f3e5;">
                ${proposal.proposalNumber} · Protocolo ${proposal.protocol?.protocolNumber || "-"}
              </p>
            </div>

            <div style="padding:26px;">
              <p style="font-size:16px; color:#1f2937;">
                Prezado(a) <strong>${proposal.client?.name || proposal.protocol?.client?.name || "cliente"}</strong>,
              </p>

              <p style="font-size:15px; color:#374151; line-height:1.6;">
                Segue a proposta comercial referente ao protocolo
                <strong>${proposal.protocol?.protocolNumber || "-"}</strong>.
                Para visualizar os detalhes, aceitar, solicitar ajuste ou recusar, acesse o botão abaixo.
              </p>

              <div style="margin:22px 0; padding:18px; background:#f8fbf9; border:1px solid #e1ebe5; border-radius:16px;">
                <p style="margin:0 0 8px; color:#64748b;">Serviço principal</p>
                <strong style="font-size:18px; color:#123c32;">
                  ${proposal.protocol?.serviceType?.name || proposal.title}
                </strong>
              </div>

              <table style="width:100%; border-collapse:collapse; margin-top:18px; font-size:14px;">
                <thead>
                  <tr style="background:#123c32; color:#ffffff;">
                    <th style="padding:10px 12px; text-align:left;">Item</th>
                    <th style="padding:10px 12px; text-align:center;">Qtd.</th>
                    <th style="padding:10px 12px; text-align:right;">Unitário</th>
                    <th style="padding:10px 12px; text-align:right;">Total</th>
                  </tr>
                </thead>
                <tbody>
                  ${itemsHtml}
                </tbody>
              </table>

              <div style="margin-top:22px; display:grid; gap:10px;">
                <div style="display:flex; justify-content:space-between; padding:12px; background:#f8fbf9; border-radius:12px;">
                  <span>Valor total</span>
                  <strong>${totalAmountText}</strong>
                </div>

                <div style="display:flex; justify-content:space-between; padding:12px; background:#f8fbf9; border-radius:12px;">
                  <span>Entrada</span>
                  <strong>${entryAmountText}</strong>
                </div>

                <div style="display:flex; justify-content:space-between; padding:12px; background:#f8fbf9; border-radius:12px;">
                  <span>Forma de pagamento</span>
                  <strong>${paymentLabel}</strong>
                </div>
              </div>

              <div style="text-align:center; margin:30px 0 18px;">
                <a
                  href="${proposalUrl}"
                  style="display:inline-block; background:#123c32; color:#ffffff; padding:14px 24px; border-radius:999px; text-decoration:none; font-weight:bold;"
                >
                  Visualizar e responder proposta
                </a>
              </div>

              <p style="font-size:13px; color:#64748b; line-height:1.5;">
                Caso o botão não abra, copie e cole este link no navegador:<br>
                <span style="color:#123c32;">${proposalUrl}</span>
              </p>
            </div>
          </div>
        </div>
      `;

      const info = await transporter.sendMail({
        from: settings.smtpFrom,
        to: clientEmail,
        subject: `Proposta Comercial — ${proposal.proposalNumber}`,
        html,
        attachments: getEmailImageAttachments(),
      });

      const previousStatus = proposal.status;
      const wasAdjustment = proposal.status === "AJUSTE_SOLICITADO";

      const updated = await prisma.proposal.update({
        where: {
          id: proposal.id,
        },
        data: {
          status: "ENVIADA",
          sentAt: new Date(),
        },
        include: {
          client: true,
          protocol: true,
          items: true,
        },
      });

      await prisma.protocol.update({
        where: {
          id: proposal.protocolId,
        },
        data: {
          status: "PROPOSTA_ENVIADA",
        },
      });

      const alreadyLogged = await prisma.proposalHistory.findFirst({
        where: {
          protocolId: proposal.protocolId,
          proposalId: proposal.id,
          eventType: wasAdjustment
            ? "PROPOSTA_AJUSTADA_ENVIADA"
            : "PROPOSTA_ENVIADA",
          recipient: clientEmail,
          createdAt: {
            gte: new Date(Date.now() - 60 * 1000),
          },
        },
      });

      if (!alreadyLogged) {
        await createProposalHistory({
          protocolId: proposal.protocolId,
          proposalId: proposal.id,
          eventType: wasAdjustment
            ? "PROPOSTA_AJUSTADA_ENVIADA"
            : "PROPOSTA_ENVIADA",
          title: wasAdjustment
            ? `Proposta ajustada ${proposal.proposalNumber} enviada ao cliente`
            : `Proposta ${proposal.proposalNumber} enviada ao cliente`,
          description: `A proposta foi enviada por e-mail para ${clientEmail}.`,
          recipient: clientEmail,
          senderName: req.user?.name || null,
          senderEmail: req.user?.email || null,
          createdById: req.user?.id || null,
          metadata: {
            proposalNumber: proposal.proposalNumber,
            previousStatus,
            messageId: info.messageId,
            publicUrl: proposalUrl,
            totalAmount: proposal.totalAmount,
            totalAmountCents: proposal.totalAmountCents,
            entryAmount: proposal.entryAmount,
            entryAmountCents: proposal.entryAmountCents,
            paymentMode: proposal.paymentMode,
          },
        });
      }

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "SEND_PROPOSAL_EMAIL",
          entity: "Proposal",
          entityId: String(proposal.id),
          description: `Proposta ${proposal.proposalNumber} enviada por e-mail para ${clientEmail}.`,
          ipAddress: req.ip,
          metadata: JSON.stringify({
            messageId: info.messageId,
            accepted: info.accepted,
            rejected: info.rejected,
            publicUrl: proposalUrl,
          }),
        },
      });

      return res.json({
        ...updated,
        publicUrl: proposalUrl,
        sent: true,
        messageId: info.messageId,
      });
    } catch (error) {
      console.error("Erro ao enviar proposta por e-mail:", error);

      if (error instanceof AmbiguousMoneyError) {
        return res.status(409).json({ code: error.code, message: error.message });
      }

      return res.status(500).json({
        message:
          error instanceof Error
            ? error.message
            : "Erro ao enviar proposta por e-mail.",
      });
    }
  }
);

app.post(
  "/users",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    const { name, email, password, role, active } = req.body;

    if (!name || !email || !password || !role) {
      return res.status(400).json({
        message: "Nome, e-mail, senha e perfil são obrigatórios.",
      });
    }

    const existing = await prisma.user.findUnique({
      where: { email },
    });

    if (existing) {
      return res.status(409).json({
        message: "Já existe usuário cadastrado com este e-mail.",
      });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    const user = await prisma.user.create({
      data: {
        name,
        email,
        passwordHash,
        role,
        active: active !== false,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        active: true,
        createdAt: true,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user?.id,
        userName: req.user?.name,
        userEmail: req.user?.email,
        userRole: req.user?.role,
        action: "CREATE_USER",
        entity: "User",
        entityId: String(user.id),
        description: `Usuário ${user.name} foi cadastrado.`,
      },
    });

    return res.status(201).json(user);
  }
);

function generatePublicToken() {
  return crypto.randomBytes(32).toString("hex");
}

async function generateProposalNumber() {
  const year = new Date().getFullYear();

  const count = await prisma.proposal.count({
    where: {
      proposalNumber: {
        startsWith: `PROP-${year}-`,
      },
    },
  });

  return `PROP-${year}-${String(count + 1).padStart(6, "0")}`;
}

function calculateProposalTotals(items: any[]) {
  const normalizedItems = items.map((item, index) => {
    const quantity = Number(item.quantity || 1);
    const money = item.unitAmountCents !== null && item.unitAmountCents !== undefined
      ? proposalItemMoneyFromCents(quantity, item.unitAmountCents)
      : proposalItemMoneyFromLegacyReais(
          quantity,
          item.unitAmount ?? item.amount
        );

    return {
      serviceName: String(item.serviceName || "").trim(),
      description: item.description || null,
      quantity,
      ...money,
      sortOrder: index + 1,
    };
  });

  const totalAmountCents = sumCents(
    normalizedItems.map((item) => item.totalAmountCents)
  );
  const totalAmount = legacyReaisFromCents(
    totalAmountCents,
    "integer-reais"
  );

  return {
    normalizedItems,
    totalAmount,
    totalAmountCents,
  };
}

app.get(
  "/users/managers",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (_req, res) => {
    const managers = await prisma.user.findMany({
      where: {
        role: "GERENTE",
        active: true,
      },
      orderBy: {
        name: "asc",
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
      },
    });

    return res.json(managers);
  }
);

app.get(
  "/appointments/availability",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const managerUserId = Number(req.query.managerUserId);
    const date = String(req.query.date || "");

    if (!managerUserId || !date) {
      return res.status(400).json({
        message: "Gestor e data são obrigatórios.",
      });
    }

    const startOfDay = new Date(`${date}T00:00:00-03:00`);
    const endOfDay = new Date(`${date}T23:59:59-03:00`);

    const appointments = await prisma.appointment.findMany({
      where: {
        managerUserId,
        status: {
          not: "CANCELADO",
        },
        scheduledAt: {
          gte: startOfDay,
          lte: endOfDay,
        },
      },
      orderBy: {
        scheduledAt: "asc",
      },
      include: {
        client: true,
        protocol: {
          include: {
            serviceType: true,
          },
        },
        manager: true,
      },
    });

    const slots = [
      "08:00",
      "09:00",
      "10:00",
      "11:00",
      "14:00",
      "15:00",
      "16:00",
      "17:00",
    ].map((time) => {
      const slotStart = new Date(`${date}T${time}:00-03:00`);
      const slotEnd = new Date(slotStart.getTime() + 60 * 60 * 1000);

      const busy = appointments.find((appointment) => {
        return (
          appointment.scheduledAt < slotEnd &&
          appointment.scheduledEndAt > slotStart
        );
      });

      return {
        time,
        available: !busy,
        appointment: busy
          ? {
              id: busy.id,
              protocolNumber: busy.protocol.protocolNumber,
              clientName: busy.client.name,
              serviceName: busy.protocol.serviceType.name,
              scheduledAt: busy.scheduledAt,
              scheduledEndAt: busy.scheduledEndAt,
            }
          : null,
      };
    });

    return res.json({
      managerUserId,
      date,
      appointments,
      slots,
    });
  }
);

app.get("/", (_req, res) => {
  res.json({
    name: "SIS Amazonika API",
    status: "online",
    port: PORT,
  });
});


// ======================================================
// RECUPERAÇÃO DE SENHA
// ======================================================

app.post(
  "/auth/forgot-password",
  async (req, res) => {
    try {
      const email =
        String(req.body?.email || "")
          .trim()
          .toLowerCase();

      /*
       * Resposta deliberadamente genérica:
       * não revela se determinado e-mail possui conta.
       */
      const genericResponse = {
        message:
          "Se o e-mail estiver cadastrado e ativo, enviaremos as instruções para redefinição da senha.",
      };

      if (!email) {
        return res.status(400).json({
          message: "Informe o e-mail.",
        });
      }

      const user =
        await prisma.user.findUnique({
          where: {
            email,
          },
        });

      if (
        !user ||
        !user.active
      ) {
        return res.json(
          genericResponse
        );
      }

      /*
       * Invalida tokens anteriores ainda não usados.
       */
      await prisma.passwordResetToken.updateMany({
        where: {
          userId:
            user.id,

          usedAt:
            null,
        },

        data: {
          usedAt:
            new Date(),
        },
      });

      const rawToken =
        crypto
          .randomBytes(32)
          .toString("hex");

      const tokenHash =
        crypto
          .createHash("sha256")
          .update(rawToken)
          .digest("hex");

      const expiresAt =
        new Date(
          Date.now() +
          30 * 60 * 1000
        );

      const ip =
        req.headers[
          "x-forwarded-for"
        ]
          ?.toString()
          .split(",")[0]
          ?.trim() ||
        req.socket.remoteAddress ||
        null;

      await prisma.passwordResetToken.create({
        data: {
          userId:
            user.id,

          tokenHash,

          expiresAt,

          requestIp:
            ip,

          requestUserAgent:
            req.headers[
              "user-agent"
            ] || null,
        },
      });

      const frontendUrl =
        String(
          process.env.FRONTEND_URL ||
          "http://localhost:5173"
        ).replace(/\/$/, "");

      const resetUrl =
        `${frontendUrl}/redefinir-senha?token=${encodeURIComponent(
          rawToken
        )}`;

      const transporter =
        await createTransporterFromSettings();

      if (!transporter) {
        console.error(
          "SMTP não configurado para recuperação de senha."
        );

        return res.status(503).json({
          message:
            "O serviço de recuperação de senha ainda não está configurado. Procure o administrador do sistema.",
        });
      }

      const smtp =
        await getSmtpSettings();

      const html =
        buildEmailLayout(
          `
            <p style="font-size:17px;margin:0 0 18px;">
              Olá, <strong>${escapeHtml(
                user.name
              )}</strong>.
            </p>

            <p style="font-size:16px;line-height:1.65;margin:0 0 22px;">
              Recebemos uma solicitação para redefinir a senha
              da sua conta no SIS Amazonika.
            </p>

            <div
              style="
                padding:18px 20px;
                background:#f4f8f6;
                border:1px solid #d9e7df;
                border-radius:14px;
                margin-bottom:24px;
              "
            >
              <strong style="color:#155e49;">
                Este link é válido por 30 minutos.
              </strong>
            </div>

            <div
              style="
                text-align:center;
                margin:28px 0;
              "
            >
              <a
                href="${resetUrl}"
                style="
                  display:inline-block;
                  padding:14px 24px;
                  background:#155e49;
                  color:#ffffff;
                  text-decoration:none;
                  border-radius:999px;
                  font-weight:700;
                "
              >
                Redefinir minha senha
              </a>
            </div>

            <p style="font-size:13px;color:#64736c;line-height:1.6;">
              Se você não solicitou a redefinição, ignore este e-mail.
              Sua senha atual continuará válida.
            </p>

            <p style="font-size:12px;color:#84928c;line-height:1.5;">
              Caso o botão não funcione, copie e cole este endereço
              no navegador:<br/>
              ${escapeHtml(resetUrl)}
            </p>
          `,
          {
            eyebrow:
              "SEGURANÇA DA CONTA",

            title:
              "Redefinição de senha",

            subtitle:
              "SIS Amazonika",
          }
        );

      await transporter.sendMail({
        from:
          smtp.smtpFrom,

        to:
          user.email,

        subject:
          "Redefinição de senha — SIS Amazonika",

        html,

        attachments:
          getEmailImageAttachments(),
      });

      await prisma.auditLog.create({
        data: {
          userId:
            user.id,

          userName:
            user.name,

          userEmail:
            user.email,

          userRole:
            user.role,

          action:
            "PASSWORD_RESET_REQUESTED",

          entity:
            "User",

          entityId:
            String(user.id),

          description:
            `Recuperação de senha solicitada para ${user.email}.`,

          ipAddress:
            ip,
        },
      });

      return res.json(
        genericResponse
      );
    } catch (error) {
      console.error(
        "Erro ao solicitar recuperação de senha:",
        error
      );

      return res.status(500).json({
        message:
          "Não foi possível processar a recuperação de senha.",
      });
    }
  }
);

app.get(
  "/auth/reset-password/validate",
  async (req, res) => {
    try {
      const token =
        String(
          req.query?.token || ""
        ).trim();

      if (!token) {
        return res.status(400).json({
          valid: false,
          message:
            "Token não informado.",
        });
      }

      const tokenHash =
        crypto
          .createHash("sha256")
          .update(token)
          .digest("hex");

      const resetToken =
        await prisma.passwordResetToken.findUnique({
          where: {
            tokenHash,
          },

          include: {
            user: {
              select: {
                email: true,
                active: true,
              },
            },
          },
        });

      const valid =
        Boolean(
          resetToken &&
          !resetToken.usedAt &&
          resetToken.expiresAt >
            new Date() &&
          resetToken.user.active
        );

      if (!valid) {
        return res.status(400).json({
          valid: false,
          message:
            "Este link é inválido, expirou ou já foi utilizado.",
        });
      }

      return res.json({
        valid: true,

        email:
          resetToken.user.email,
      });
    } catch (error) {
      console.error(
        "Erro ao validar recuperação:",
        error
      );

      return res.status(500).json({
        valid: false,
        message:
          "Não foi possível validar o link.",
      });
    }
  }
);

app.post(
  "/auth/reset-password",
  async (req, res) => {
    try {
      const token =
        String(
          req.body?.token || ""
        ).trim();

      const password =
        String(
          req.body?.password || ""
        );

      if (
        !token ||
        !password
      ) {
        return res.status(400).json({
          message:
            "Token e nova senha são obrigatórios.",
        });
      }

      if (
        password.length < 8
      ) {
        return res.status(400).json({
          message:
            "A nova senha deve possuir pelo menos 8 caracteres.",
        });
      }

      const tokenHash =
        crypto
          .createHash("sha256")
          .update(token)
          .digest("hex");

      const resetToken =
        await prisma.passwordResetToken.findUnique({
          where: {
            tokenHash,
          },

          include: {
            user: true,
          },
        });

      if (
        !resetToken ||
        resetToken.usedAt ||
        resetToken.expiresAt <=
          new Date() ||
        !resetToken.user.active
      ) {
        return res.status(400).json({
          message:
            "Este link é inválido, expirou ou já foi utilizado.",
        });
      }

      const passwordHash =
        await bcrypt.hash(
          password,
          12
        );

      const ip =
        req.headers[
          "x-forwarded-for"
        ]
          ?.toString()
          .split(",")[0]
          ?.trim() ||
        req.socket.remoteAddress ||
        null;

      await prisma.$transaction([
        prisma.user.update({
          where: {
            id:
              resetToken.userId,
          },

          data: {
            passwordHash,
          },
        }),

        prisma.passwordResetToken.update({
          where: {
            id:
              resetToken.id,
          },

          data: {
            usedAt:
              new Date(),

            usedIp:
              ip,

            usedUserAgent:
              req.headers[
                "user-agent"
              ] || null,
          },
        }),
      ]);

      await prisma.auditLog.create({
        data: {
          userId:
            resetToken.user.id,

          userName:
            resetToken.user.name,

          userEmail:
            resetToken.user.email,

          userRole:
            resetToken.user.role,

          action:
            "PASSWORD_RESET_COMPLETED",

          entity:
            "User",

          entityId:
            String(
              resetToken.user.id
            ),

          description:
            "Senha redefinida por fluxo de recuperação.",

          ipAddress:
            ip,
        },
      });

      return res.json({
        message:
          "Senha redefinida com sucesso. Você já pode acessar o sistema.",
      });
    } catch (error) {
      console.error(
        "Erro ao redefinir senha:",
        error
      );

      return res.status(500).json({
        message:
          "Não foi possível redefinir a senha.",
      });
    }
  }
);


app.post("/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        message: "E-mail e senha são obrigatórios.",
      });
    }

    const normalizedEmail = String(email).trim().toLowerCase();

    const user = await prisma.user.findUnique({
      where: {
        email: normalizedEmail,
      },
    });

    if (!user) {
      return res.status(401).json({
        message: "Usuário não cadastrado no sistema.",
      });
    }

    if (!user.active) {
      return res.status(403).json({
        message: "Usuário inativo. Procure o programador do sistema.",
      });
    }

    const passwordOk = await bcrypt.compare(String(password), user.passwordHash);

    if (!passwordOk) {
      return res.status(401).json({
        message: "Senha inválida.",
      });
    }

    const ip =
      req.headers["x-forwarded-for"]?.toString().split(",")[0]?.trim() ||
      req.socket.remoteAddress ||
      null;

    const updatedUser = await prisma.user.update({
      where: {
        id: user.id,
      },
      data: {
        lastLoginAt: new Date(),
        lastLoginIp: ip,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: updatedUser.id,
        userName: updatedUser.name,
        userEmail: updatedUser.email,
        userRole: updatedUser.role,
        action: "LOGIN",
        entity: "User",
        entityId: String(updatedUser.id),
        description: `Login realizado por ${updatedUser.name}.`,
        metadata: JSON.stringify({
          ip,
        }),
      },
    });

    const token = jwt.sign(
      {
        id: updatedUser.id,
        name: updatedUser.name,
        email: updatedUser.email,
        role: updatedUser.role,
      },
      process.env.JWT_SECRET || "amazonika-local-dev-secret",
      {
        expiresIn: "8h",
      }
    );

    return res.json({
      token,
      user: {
        id: updatedUser.id,
        name: updatedUser.name,
        email: updatedUser.email,
        role: updatedUser.role,
        active: updatedUser.active,
        lastLoginAt: updatedUser.lastLoginAt,
      },
    });
  } catch (err) {
    console.error(err);

    return res.status(500).json({
      message: "Erro interno ao realizar login.",
    });
  }
});


app.get("/auth/me", authMiddleware, async (req: AuthRequest, res) => {
  if (!req.user) {
    return res.status(401).json({ message: "Usuário não autenticado." });
  }

  const user = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      active: true,
      lastLoginAt: true,
      lastLoginIp: true,
      createdAt: true,
    },
  });

  return res.json({ user });
});

app.get(
  "/users",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (_req, res) => {
    const users = await prisma.user.findMany({
      orderBy: {
        createdAt: "desc",
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        active: true,
        lastLoginAt: true,
        lastLoginIp: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return res.json(users);
  }
);

app.patch(
  "/users/:id",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    const id = Number(req.params.id);

    const { name, email, role, active, password } = req.body;

    if (!name || !email || !role) {
      return res.status(400).json({
        message: "Nome, e-mail e perfil são obrigatórios.",
      });
    }

    const data: any = {
      name,
      email,
      role,
      active: active !== false,
    };

    if (password) {
      data.passwordHash = await bcrypt.hash(password, 10);
    }

    const user = await prisma.user.update({
      where: { id },
      data,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        active: true,
        lastLoginAt: true,
        lastLoginIp: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user?.id,
        userName: req.user?.name,
        userEmail: req.user?.email,
        userRole: req.user?.role,
        action: "UPDATE_USER",
        entity: "User",
        entityId: String(user.id),
        description: `Usuário ${user.name} foi atualizado.`,
      },
    });

    return res.json(user);
  }
);

app.patch(
  "/users/:id/toggle-active",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    const id = Number(req.params.id);

    const user = await prisma.user.findUnique({
      where: { id },
    });

    if (!user) {
      return res.status(404).json({
        message: "Usuário não encontrado.",
      });
    }

    const updated = await prisma.user.update({
      where: { id },
      data: {
        active: !user.active,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        active: true,
        lastLoginAt: true,
        createdAt: true,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user?.id,
        userName: req.user?.name,
        userEmail: req.user?.email,
        userRole: req.user?.role,
        action: updated.active ? "ACTIVATE_USER" : "DEACTIVATE_USER",
        entity: "User",
        entityId: String(updated.id),
        description: `Usuário ${updated.name} foi ${
          updated.active ? "ativado" : "desativado"
        }.`,
      },
    });

    return res.json(updated);
  }
);

app.get(
  "/audit-logs",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (_req, res) => {
    const logs = await prisma.auditLog.findMany({
      orderBy: {
        createdAt: "desc",
      },
      take: 200,
    });

    return res.json(logs);
  }
);

app.get("/service-types", async (_req, res) => {
  /*
   * Fonte única de serviços do SIS Amazonika:
   * Catálogo Técnico-Comercial.
   *
   * Mantemos a rota /service-types por compatibilidade
   * com as telas existentes.
   */
  const services = await prisma.catalogService.findMany({
    where: {
      active: true,
    },
    orderBy: [
      {
        category: {
          sortOrder: "asc",
        },
      },
      {
        sortOrder: "asc",
      },
      {
        name: "asc",
      },
    ],
    include: {
      category: true,
    },
  });

  return res.json(
    services.map((service) => ({
      id: service.id,
      name: service.name,
      description:
        service.shortDescription ||
        service.proposalDescription ||
        null,
      active: service.active,

      code: service.code,
      acronym: service.acronym,
      categoryId: service.categoryId,
      category: service.category,
    }))
  );
});

app.post(
  "/service-types",
  authMiddleware,
  requireRoles(["PROGRAMADOR", "GERENTE"]),
  async (req, res) => {
    const { name, description } = req.body;

    if (!name) {
      return res.status(400).json({ message: "Nome do serviço é obrigatório." });
    }

    const service = await prisma.serviceType.create({
      data: {
        name,
        description,
        active: true,
      },
    });

    return res.status(201).json(service);
  }
);

app.get(
  "/management/prolabore-summary",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const month = getCompetenceMonth(String(req.query.month || ""));
      const user = (req as any).user;

      const data = await calculateManagementFinance(month, user?.id);

      return res.json(data);
    } catch (error) {
      console.error("Erro ao calcular pró-labore:", error);

      return res.status(500).json({
        message: "Erro ao calcular caixa e pró-labore.",
      });
    }
  }
);


app.post(
  "/management/prolabore-advances",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const user = (req as any).user;

      const managerUserId = Number(req.body.managerUserId);
      const competenceMonth = getCompetenceMonth(req.body.competenceMonth);
      const amountCents = reaisInputToCents(
        req.body.amount,
        "Valor do adiantamento"
      );
      const paidAt = req.body.paidAt ? new Date(req.body.paidAt) : new Date();

      if (!managerUserId || amountCents <= 0) {
        return res.status(400).json({
          message: "Gestor e valor do adiantamento são obrigatórios.",
        });
      }

      const amount = legacyReaisFromCents(amountCents, "integer-reais");

      const manager = await prisma.user.findFirst({
        where: {
          id: managerUserId,
          role: "GERENTE",
          active: true,
        },
      });

      if (!manager) {
        return res.status(404).json({
          message: "Gestor não encontrado ou inativo.",
        });
      }

      const advance = await prisma.proLaboreAdvance.create({
        data: {
          managerUserId,
          competenceMonth,
          amount,
          amountCents,
          paidAt,
          description: req.body.description || "Adiantamento de pró-labore",
          notes: req.body.notes || null,
          createdById: user?.id,
        },
        include: {
          manager: true,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: user?.id,
          userName: user?.name,
          userEmail: user?.email,
          userRole: user?.role,
          action: "CREATE_PROLABORE_ADVANCE",
          entity: "ProLaboreAdvance",
          entityId: String(advance.id),
          description: `Adiantamento de pró-labore registrado para ${manager.name}.`,
          ipAddress: req.ip,
        },
      });

      return res.status(201).json(advance);
    } catch (error) {
      console.error("Erro ao criar adiantamento de pró-labore:", error);

      return res.status(500).json({
        message: "Erro ao criar adiantamento de pró-labore.",
      });
    }
  }
);

app.delete(
  "/management/prolabore-advances/:id",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const id = Number(req.params.id);
      const user = (req as any).user;

      const advance = await prisma.proLaboreAdvance.findUnique({
        where: { id },
        include: {
          manager: true,
        },
      });

      if (!advance) {
        return res.status(404).json({
          message: "Adiantamento não encontrado.",
        });
      }

      await prisma.proLaboreAdvance.delete({
        where: { id },
      });

      await prisma.auditLog.create({
        data: {
          userId: user?.id,
          userName: user?.name,
          userEmail: user?.email,
          userRole: user?.role,
          action: "DELETE_PROLABORE_ADVANCE",
          entity: "ProLaboreAdvance",
          entityId: String(id),
          description: `Adiantamento de pró-labore excluído para ${advance.manager.name}.`,
          ipAddress: req.ip,
        },
      });

      return res.status(204).send();
    } catch (error) {
      console.error("Erro ao excluir adiantamento:", error);

      return res.status(500).json({
        message: "Erro ao excluir adiantamento.",
      });
    }
  }
);

app.get(
  "/clients/search",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const q = String(req.query.q || "").trim();

      if (!q) {
        return res.json([]);
      }

      const clients = await prisma.client.findMany({
        where: {
          OR: [
            {
              name: {
                contains: q,
              },
            },
            {
              email: {
                contains: q,
              },
            },
            {
              cpfCnpj: {
                contains: q,
              },
            },
            {
              phone: {
                contains: q,
              },
            },
            {
              whatsapp: {
                contains: q,
              },
            },
          ],
        },
        orderBy: {
          name: "asc",
        },
        take: 20,
      });

      return res.json(clients);
    } catch (error) {
      console.error("Erro ao buscar clientes:", error);

      return res.status(500).json({
        message: "Erro ao buscar clientes.",
      });
    }
  }
);

app.get(
  "/clients",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (_req, res) => {
    try {
      const clients = await prisma.client.findMany({
        orderBy: {
          name: "asc",
        },

        select: {
          id: true,
          name: true,
          personType: true,
          cpfCnpj: true,
          phone: true,
          whatsapp: true,
          email: true,
          address: true,
          city: true,
          state: true,
          notes: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      return res.json(clients);
    } catch (error) {
      console.error(
        "Erro ao listar clientes:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao listar clientes.",
      });
    }
  }
);

app.post(
  "/clients",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const {
      name,
      personType,
      cpfCnpj,
      phone,
      whatsapp,
      email,
      address,
      city,
      state,
      notes,
    } = req.body;

    if (!name) {
      return res.status(400).json({ message: "Nome do cliente é obrigatório." });
    }

    const client = await prisma.client.create({
      data: {
        name,
        personType,
        cpfCnpj,
        phone,
        whatsapp,
        email,
        address,
        city,
        state,
        notes,
      },
    });

    return res.status(201).json(client);
  }
);

app.get("/protocols", authMiddleware, async (req: AuthRequest, res) => {
  const protocols = await prisma.protocol.findMany({
    orderBy: { createdAt: "desc" },
include: {
  client: true,
  serviceType: true,
  responsibleUser: true,
  appointments: {
    include: {
      manager: true,
      client: true,
    },
    orderBy: {
      scheduledAt: "desc",
    },
  },
  documents: true,
  payments: true,
  contracts: true,
}
  });

  return res.json(protocols);
});

app.get("/protocols/:id", authMiddleware, async (req, res) => {
  const id = Number(req.params.id);

  const protocol = await prisma.protocol.findUnique({
    where: { id },
    include: {
      client: true,
      serviceType: true,
      appointments: {
        include: {
          manager: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
        orderBy: {
          scheduledAt: "desc",
        },
      },
      payments: true,
      contracts: true,
      documents: {
        orderBy: {
          createdAt: "desc",
        },
      },
    },
  });

  if (!protocol) {
    return res.status(404).json({ message: "Protocolo não encontrado." });
  }

  return res.json(protocol);
});

app.post(
  "/protocols",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    const {
      clientId,
      serviceTypeId,
      description,
      priority,
      estimatedValue,
      estimatedValueCents: requestedEstimatedValueCents,
      deadlineDate,
    } = req.body;

    if (!clientId || !serviceTypeId) {
      return res
        .status(400)
        .json({ message: "Cliente e tipo de serviço são obrigatórios." });
    }

    const protocolNumber = await nextProtocolNumber();
    const estimatedValueCents =
      requestedEstimatedValueCents !== undefined &&
      requestedEstimatedValueCents !== null &&
      requestedEstimatedValueCents !== ""
        ? requireCanonicalCents(requestedEstimatedValueCents, "Valor estimado")
        : estimatedValue !== undefined && estimatedValue !== null && estimatedValue !== ""
        ? reaisInputToCents(estimatedValue, "Valor estimado legado")
        : null;

    const protocol = await prisma.protocol.create({
      data: {
        protocolNumber,
        clientId: Number(clientId),
        serviceTypeId: Number(serviceTypeId),
        description,
        priority,
        estimatedValue:
          estimatedValueCents !== null
            ? legacyReaisFromCents(
                estimatedValueCents,
                "decimal-reais"
              )
            : null,
        estimatedValueCents,
        deadlineDate: deadlineDate ? new Date(deadlineDate) : null,
        createdByUserId: req.user?.id,
        responsibleUserId: req.user?.id,
      },
      include: {
        client: true,
        serviceType: true,
      },
    });

    return res.status(201).json(protocol);
  }
);

app.patch(
  "/protocols/:id/status",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const id = Number(req.params.id);
    const { status } = req.body;

    if (!status) {
      return res.status(400).json({ message: "Status é obrigatório." });
    }

    const protocol = await prisma.protocol.update({
      where: { id },
      data: { status },
      include: {
        client: true,
        serviceType: true,
      },
    });

    return res.json(protocol);
  }
);

app.patch(
  "/finance/transactions/:id/charge-client-data",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const transactionId = Number(req.params.id);

    if (
      !Number.isInteger(transactionId) ||
      transactionId <= 0
    ) {
      return res.status(400).json({
        message: "Lançamento financeiro inválido.",
      });
    }

    const transaction =
      await prisma.financialTransaction.findUnique({
        where: {
          id: transactionId,
        },
        include: {
          client: true,
          protocol: {
            include: {
              client: true,
            },
          },
        },
      });

    if (!transaction) {
      return res.status(404).json({
        message: "Lançamento financeiro não encontrado.",
      });
    }

    const client =
      transaction.client ||
      transaction.protocol?.client ||
      null;

    if (!client) {
      return res.status(400).json({
        message:
          "O lançamento não possui cliente vinculado.",
      });
    }

    const {
      name,
      personType,
      cpfCnpj,
      email,
      phone,
      whatsapp,
    } = req.body || {};

    const normalizedName =
      String(name || "").trim();

    const normalizedPersonType =
      personType === "PJ" ? "PJ" : "PF";

    const normalizedDocument =
      String(cpfCnpj || "").trim();

    const normalizedEmail =
      String(email || "").trim();

    const normalizedPhone =
      String(phone || "").trim();

    const normalizedWhatsapp =
      String(whatsapp || "").trim();

    if (!normalizedName) {
      return res.status(400).json({
        message:
          "Nome ou razão social do cliente é obrigatório.",
      });
    }

    if (
      !isValidFinancePixDocument(
        normalizedDocument
      )
    ) {
      return res.status(400).json({
        message:
          "CPF/CNPJ inválido para emissão da cobrança.",
      });
    }

    const documentDigits =
      normalizeFinanceDocument(
        normalizedDocument
      );

    if (
      normalizedPersonType === "PF" &&
      documentDigits.length !== 11
    ) {
      return res.status(400).json({
        message:
          "Para Pessoa Física, informe um CPF válido.",
      });
    }

    if (
      normalizedPersonType === "PJ" &&
      documentDigits.length !== 14
    ) {
      return res.status(400).json({
        message:
          "Para Pessoa Jurídica, informe um CNPJ válido.",
      });
    }

    if (
      transaction.emailNotificationEnabled !== false &&
      !normalizedEmail
    ) {
      return res.status(400).json({
        message:
          "O e-mail é obrigatório porque o envio de e-mail está ativado para esta cobrança.",
      });
    }

    const updatedClient =
      await prisma.client.update({
        where: {
          id: client.id,
        },
        data: {
          name: normalizedName,
          personType: normalizedPersonType,
          cpfCnpj: normalizedDocument,
          email: normalizedEmail,
          phone: normalizedPhone,
          whatsapp: normalizedWhatsapp,
        },
        select: {
          id: true,
          name: true,
          personType: true,
          cpfCnpj: true,
          email: true,
          phone: true,
          whatsapp: true,
          address: true,
          city: true,
          state: true,
          notes: true,
        },
      });

    return res.json(updatedClient);
  }
);

app.patch(
  "/clients/:id",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const id = Number(req.params.id);

    const {
      name,
      personType,
      cpfCnpj,
      phone,
      whatsapp,
      email,
      address,
      city,
      state,
      notes,
    } = req.body;

    if (!name) {
      return res.status(400).json({
        message: "Nome do cliente é obrigatório.",
      });
    }

    const client = await prisma.client.update({
      where: { id },
      data: {
        name,
        personType,
        cpfCnpj,
        phone,
        whatsapp,
        email,
        address,
        city,
        state,
        notes,
      },
    });

    return res.json(client);
  }
);

app.get("/appointments", authMiddleware, async (_req, res) => {
  const appointments = await prisma.appointment.findMany({
    orderBy: { scheduledAt: "asc" },
    include: {
      client: true,
      manager: {
        select: {
          id: true,
          name: true,
          email: true,
        },
      },
      protocol: {
        include: {
          serviceType: true,
        },
      },
    },
  });

  return res.json(appointments);
});

app.post(
  "/appointments",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const {
      protocolId,
      clientId,
      managerUserId,
      scheduledAt,
      durationMinutes,
      timezone,
      meetingType,
      location,
      meetingLink,
      notes,
    } = req.body;

    if (!protocolId || !clientId || !managerUserId || !scheduledAt) {
      return res.status(400).json({
        message: "Protocolo, cliente, gestor e data/hora são obrigatórios.",
      });
    }

    const start = new Date(scheduledAt);
    const duration = Number(durationMinutes || 60);
    const end = new Date(start.getTime() + duration * 60 * 1000);

    const manager = await prisma.user.findFirst({
      where: {
        id: Number(managerUserId),
        role: "GERENTE",
        active: true,
      },
    });

    if (!manager) {
      return res.status(400).json({
        message: "Gestor inválido ou inativo.",
      });
    }

    const overlapping = await prisma.appointment.findFirst({
      where: {
        managerUserId: Number(managerUserId),
        status: {
          not: "CANCELADO",
        },
        scheduledAt: {
          lt: end,
        },
        scheduledEndAt: {
          gt: start,
        },
      },
      include: {
        client: true,
        protocol: true,
      },
    });

    if (overlapping) {
      return res.status(409).json({
        message: `Horário indisponível. O gestor já possui agendamento neste intervalo com ${overlapping.client.name}, protocolo ${overlapping.protocol.protocolNumber}.`,
      });
    }

    const appointment = await prisma.appointment.create({
      data: {
        protocolId: Number(protocolId),
        clientId: Number(clientId),
        managerUserId: Number(managerUserId),
        scheduledAt: start,
        scheduledEndAt: end,
        timezone: timezone || "America/Belem",
        meetingType,
        location,
        meetingLink,
        notes,
      },
      include: {
        client: true,
        manager: true,
        protocol: {
          include: {
            serviceType: true,
          },
        },
      },
    });

    await prisma.protocol.update({
      where: { id: Number(protocolId) },
      data: {
        status: "AGENDADO",
        responsibleUserId: Number(managerUserId),
      },
    });

        let emailResult = null;

try {
  emailResult = await sendAppointmentNotificationEmail(appointment.protocolId);
} catch (emailError) {
  console.error("Erro ao enviar e-mail automático do agendamento:", emailError);

  emailResult = {
    sent: false,
    error:
      emailError instanceof Error
        ? emailError.message
        : "Erro desconhecido ao enviar e-mail.",
  };
}

    const companyAlertEmail = process.env.COMPANY_ALERT_EMAIL;

    const recipients = [
      manager.email,
      companyAlertEmail,
    ].filter(Boolean) as string[];

    await prisma.notificationLog.create({
      data: {
        protocolId: appointment.protocolId,
        appointmentId: appointment.id,
        clientId: appointment.clientId,
        type: "EMAIL_GESTOR_AGENDAMENTO",
        recipient: recipients.join(","),
        subject: `Novo agendamento - ${appointment.protocol.protocolNumber}`,
        status: recipients.length > 0 ? "PROCESSADO" : "SEM_DESTINATARIO",
        sentAt: new Date(),
      },
    });

    return res.status(201).json({
  ...appointment,
  emailResult,
});
  }
);

app.patch(
  "/appointments/:id",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const id = Number(req.params.id);

    const {
      managerUserId,
      scheduledAt,
      durationMinutes,
      timezone,
      meetingType,
      location,
      meetingLink,
      notes,
      status,
    } = req.body;

    const current = await prisma.appointment.findUnique({
      where: { id },
      include: {
        protocol: true,
        client: true,
      },
    });

    if (!current) {
      return res.status(404).json({
        message: "Agendamento não encontrado.",
      });
    }

    const start = scheduledAt ? new Date(scheduledAt) : current.scheduledAt;
    const duration = Number(durationMinutes || 60);
    const end = new Date(start.getTime() + duration * 60 * 1000);

    const targetManagerUserId = managerUserId
      ? Number(managerUserId)
      : current.managerUserId;

    if (!targetManagerUserId) {
      return res.status(400).json({
        message: "Gestor responsável é obrigatório.",
      });
    }

    const manager = await prisma.user.findFirst({
      where: {
        id: targetManagerUserId,
        role: "GERENTE",
        active: true,
      },
    });

    if (!manager) {
      return res.status(400).json({
        message: "Gestor inválido ou inativo.",
      });
    }

    const overlapping = await prisma.appointment.findFirst({
      where: {
        id: {
          not: id,
        },
        managerUserId: targetManagerUserId,
        status: {
          not: "CANCELADO",
        },
        scheduledAt: {
          lt: end,
        },
        scheduledEndAt: {
          gt: start,
        },
      },
      include: {
        client: true,
        protocol: true,
      },
    });

    if (overlapping) {
      return res.status(409).json({
        message: `Horário indisponível. O gestor já possui agendamento neste intervalo com ${overlapping.client.name}, protocolo ${overlapping.protocol.protocolNumber}.`,
      });
    }

    const appointment = await prisma.appointment.update({
      where: { id },
      data: {
        managerUserId: targetManagerUserId,
        scheduledAt: start,
        scheduledEndAt: end,
        timezone: timezone || current.timezone || "America/Belem",
        meetingType,
        location,
        meetingLink,
        notes,
        status,
      },
      include: {
        client: true,
        manager: true,
        protocol: {
          include: {
            serviceType: true,
          },
        },
      },
    });

    await prisma.protocol.update({
      where: { id: current.protocolId },
      data: {
        responsibleUserId: targetManagerUserId,
      },
    });

    return res.json(appointment);
  }
);

app.post(
  "/protocols/:id/documents",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  upload.single("file"),
  async (req: AuthRequest, res) => {
    const protocolId = Number(req.params.id);
    const { documentType, notes } = req.body;

    if (!req.file) {
      return res.status(400).json({
        message: "Arquivo não enviado.",
      });
    }

    const protocol = await prisma.protocol.findUnique({
      where: { id: protocolId },
    });

    if (!protocol) {
      return res.status(404).json({
        message: "Protocolo não encontrado.",
      });
    }

    const document = await prisma.document.create({
      data: {
        protocolId,
        clientId: protocol.clientId,
        uploadedByUserId: req.user?.id,
        documentType: documentType || "DOCUMENTO_INICIAL",
        fileName: req.file.originalname,
        filePath: `/uploads/documents/${req.file.filename}`,
        mimeType: req.file.mimetype,
        size: req.file.size,
        notes,
      },
    });

    return res.status(201).json(document);
  }
);

app.get("/payments", authMiddleware, async (_req, res) => {
  const payments = await prisma.payment.findMany({
    orderBy: { dueDate: "asc" },
    include: {
      client: true,
      protocol: true,
      contract: true,
    },
  });

  return res.json(payments);
});

app.post(
  "/payments",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const {
      contractId,
      protocolId,
      clientId,
      description,
      amount,
      dueDate,
      status,
      paymentMethod,
      installmentNumber,
      totalInstallments,
      notes,
    } = req.body;

    if (
      !protocolId ||
      !clientId ||
      !description ||
      amount === undefined ||
      amount === null ||
      amount === "" ||
      !dueDate
    ) {
      return res.status(400).json({
        message: "Protocolo, cliente, descrição, valor e vencimento são obrigatórios.",
      });
    }

    let amountCents: number;

    try {
      amountCents = assertPrismaIntCents(
        parseReaisInput(String(amount), "en-US")
      );
    } catch (moneyError) {
      return res.status(400).json({
        message:
          moneyError instanceof Error
            ? moneyError.message
            : "Valor do pagamento inválido.",
      });
    }

    if (amountCents <= 0) {
      return res.status(400).json({
        message: "O valor do pagamento deve ser maior que zero.",
      });
    }

    const payment = await prisma.payment.create({
      data: {
        contractId: contractId ? Number(contractId) : null,
        protocolId: Number(protocolId),
        clientId: Number(clientId),
        description,
        amount: amountCents / 100,
        amountCents,
        dueDate: new Date(dueDate),
        status: status || "PENDENTE",
        paymentMethod,
        installmentNumber: installmentNumber ? Number(installmentNumber) : null,
        totalInstallments: totalInstallments ? Number(totalInstallments) : null,
        notes,
      },
    });

    return res.status(201).json(payment);
  }
);

app.patch(
  "/payments/:id/pay",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const id = Number(req.params.id);

    const payment = await prisma.payment.update({
      where: { id },
      data: {
        status: "PAGO",
        paidDate: new Date(),
      },
    });

    return res.json(payment);
  }
);

function generatePaymentPublicToken() {
  return crypto.randomBytes(24).toString("hex");
}

function generateBbPaymentTxid(paymentId: number) {
  const base = `AMZPAY${paymentId}${Date.now()}${crypto
    .randomBytes(4)
    .toString("hex")}`;

  return base.replace(/[^a-zA-Z0-9]/g, "").slice(0, 35);
}

function paymentAmountToCents(payment: {
  amount?: number | null;
  amountCents?: number | null;
}) {
  // Compatibilidade transitória e explícita para pagamentos históricos.
  return requirePositiveOperationalCents({
    canonicalCents: payment.amountCents,
    legacyReais: payment.amount,
    legacyClassification: "LEGACY_CONFIRMED",
    label: "Valor do pagamento",
  });
}

function billingChargeAmountToCents(charge: {
  amount?: number | null;
  amountCents?: number | null;
}) {
  return requirePositiveOperationalCents({
    canonicalCents: charge.amountCents,
    legacyReais: charge.amount,
    legacyClassification: "AMBIGUOUS",
    label: "Valor da cobrança",
  });
}

function extractBbPixCopiaECola(result: any) {
  return result?.pixCopiaECola || result?.emv || result?.brCode || null;
}

function extractBbChargeLocation(result: any) {
  return result?.location || result?.loc?.location || null;
}

function extractBbChargeId(result: any) {
  if (result?.loc?.id !== undefined && result?.loc?.id !== null) {
    return String(result.loc.id);
  }

  if (result?.location) {
    return String(result.location);
  }

  return null;
}

app.post(
  "/payments/:id/issue-bb-pix",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID do pagamento inválido.",
        });
      }

      const payment = await prisma.payment.findUnique({
        where: { id },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: true,
        },
      });

      if (!payment) {
        return res.status(404).json({
          message: "Pagamento não encontrado.",
        });
      }

      if (payment.status === "PAGO") {
        return res.status(400).json({
          message: "Este pagamento já está marcado como pago.",
        });
      }

      if (payment.status === "CANCELADO") {
        return res.status(400).json({
          message: "Não é possível emitir cobrança para pagamento cancelado.",
        });
      }

      const amountInCents = paymentAmountToCents(payment);

      if (amountInCents <= 0) {
        return res.status(400).json({
          message: "Valor inválido para emissão da cobrança Pix.",
        });
      }

      const txid = payment.txid || generateBbPaymentTxid(payment.id);

      const description =
        payment.description ||
        `Pagamento do protocolo ${payment.protocol.protocolNumber}`;

      const bbResult = await createBbPixCharge({
        txid,
        amountInCents,
        debtorName: payment.client.name,
        debtorCpfCnpj: payment.client.cpfCnpj,
        description,
      });

      const pixCopiaECola = extractBbPixCopiaECola(bbResult);
      const location = extractBbChargeLocation(bbResult);
      const providerChargeId = extractBbChargeId(bbResult);

      const updated = await prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: "PENDENTE",
          paymentMethod: "PIX_BB",
          provider: "BB",
          providerEnv: process.env.BB_ENV || "SANDBOX",
          providerChargeId,
          txid,
          pixCopiaECola,
          pixQrCode: location,
          boletoLinhaDigitavel: payment.boletoLinhaDigitavel || null,
          boletoUrl: payment.boletoUrl || null,
          providerRaw: JSON.stringify(bbResult),
          publicToken: payment.publicToken || generatePaymentPublicToken(),
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: true,
        },
      });

      await createProposalHistory({
        protocolId: payment.protocolId,
        proposalId: payment.contract?.proposalId || null,
        eventType: "COBRANCA_BB_PIX_EMITIDA",
        title: `Cobrança Pix BB emitida`,
        description: `Cobrança Pix emitida para ${payment.client.name}, no valor de ${formatCurrencyBRFromCents(
          paymentAmountToCents(payment),
          "Valor do pagamento"
        )}.`,
        recipient: payment.client.email || null,
        senderName: req.user?.name || null,
        senderEmail: req.user?.email || null,
        createdById: req.user?.id || null,
        metadata: {
          paymentId: payment.id,
          contractId: payment.contractId,
          protocolId: payment.protocolId,
          txid,
          provider: "BB",
          providerEnv: process.env.BB_ENV || "SANDBOX",
          amount: payment.amount,
          amountCents: payment.amountCents,
          pixCopiaECola,
          location,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "ISSUE_BB_PIX_PAYMENT",
          entity: "Payment",
          entityId: String(payment.id),
          description: `Cobrança Pix BB emitida para o pagamento ${payment.id}.`,
          ipAddress: req.ip,
          metadata: JSON.stringify({
            txid,
            providerChargeId,
            pixCopiaECola,
            location,
          }),
        },
      });

      return res.json(updated);
    } catch (error: any) {
      console.error("Erro ao emitir cobrança Pix BB:", {
        message: error?.message,
        status: error?.response?.status,
        data: error?.response?.data,
      });

      return res.status(500).json({
        message:
          error?.response?.data?.detail ||
          error?.response?.data?.message ||
          error?.message ||
          "Erro ao emitir cobrança Pix BB.",
        bbError: error?.response?.data || null,
      });
    }
  }
);

app.get(
  "/payments/:id/bb-pix-status",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID do pagamento inválido.",
        });
      }

      const payment = await prisma.payment.findUnique({
        where: { id },
        include: {
          client: true,
          protocol: true,
          contract: true,
        },
      });

      if (!payment) {
        return res.status(404).json({
          message: "Pagamento não encontrado.",
        });
      }

      if (!payment.txid) {
        return res.status(400).json({
          message: "Este pagamento ainda não possui TXID BB Pix.",
        });
      }

      const bbResult = await getBbPixCharge(payment.txid);

      const bbStatus = String(bbResult?.status || "").toUpperCase();

      let updated = payment;

      if (bbStatus === "CONCLUIDA" && payment.status !== "PAGO") {
        updated = await prisma.payment.update({
          where: { id: payment.id },
          data: {
            status: "PAGO",
            paidDate: new Date(),
            providerRaw: JSON.stringify(bbResult),
          },
          include: {
            client: true,
            protocol: true,
            contract: true,
          },
        });

        await createProposalHistory({
          protocolId: payment.protocolId,
          proposalId: payment.contract?.proposalId || null,
          eventType: "PAGAMENTO_CONFIRMADO",
          title: `Pagamento confirmado`,
          description: `O pagamento da cobrança Pix foi confirmado pelo Banco do Brasil.`,
          recipient: payment.client.email || null,
          senderName: "Banco do Brasil",
          senderEmail: null,
          metadata: {
            paymentId: payment.id,
            txid: payment.txid,
            provider: "BB",
            status: bbStatus,
            paidAt: new Date().toISOString(),
          },
        });
      } else {
        updated = await prisma.payment.update({
          where: { id: payment.id },
          data: {
            providerRaw: JSON.stringify(bbResult),
          },
          include: {
            client: true,
            protocol: true,
            contract: true,
          },
        });
      }

      return res.json({
        payment: updated,
        bbStatus,
        bbResult,
      });
    } catch (error: any) {
      console.error("Erro ao consultar status Pix BB:", {
        message: error?.message,
        status: error?.response?.status,
        data: error?.response?.data,
      });

      return res.status(500).json({
        message:
          error?.response?.data?.detail ||
          error?.response?.data?.message ||
          error?.message ||
          "Erro ao consultar status Pix BB.",
        bbError: error?.response?.data || null,
      });
    }
  }
);


// ======================================================
// FINANCEIRO PREMIUM
// Acesso: GERENTE e PROGRAMADOR
// Compatível com schema atual:
// FinancialTransaction: type ENTRADA/SAIDA, source, status,
// dueDate, paidAt, competenceMonth, clientName, protocol, category
// ======================================================

function confirmedHistoricalAmountCents(
  item: { amount?: unknown; amountCents?: unknown },
  label: string,
) {
  return resolveOperationalMoney({
    canonicalCents: item.amountCents,
    legacyReais: item.amount,
    legacyClassification: "LEGACY_CONFIRMED",
    label,
  }).amountCents;
}

function legacyDecimalReais(cents: number) {
  return legacyReaisFromCents(cents, "decimal-reais");
}

async function calculateManagementFinance(month: string, currentUserId?: number) {
  const competenceMonth = getCompetenceMonth(month);
  const { start, end } = getMonthRange(competenceMonth);

  const cashSetting = await prisma.managementCashSetting.upsert({
    where: {
      competenceMonth,
    },
    update: {},
    create: {
      competenceMonth,
      cashPercent: 10,
      notes: "Percentual padrão inicial do caixa da empresa.",
      createdById: currentUserId,
    },
  });

  const managers = await prisma.user.findMany({
    where: {
      active: true,
      role: "GERENTE",
    },
    orderBy: {
      name: "asc",
    },
    select: {
      id: true,
      name: true,
      email: true,
    },
  });

  const receivedTransactions = await prisma.financialTransaction.findMany({
    where: {
      type: "ENTRADA",
      status: "PAGO",
      OR: [
        {
          competenceMonth,
        },
        {
          paidAt: {
            gte: start,
            lt: end,
          },
        },
      ],
    },
    include: {
      category: true,
      protocol: {
        include: {
          client: true,
          serviceType: true,
        },
      },
    },
    orderBy: {
      paidAt: "desc",
    },
  });

  const paidExpenses = await prisma.financialTransaction.findMany({
    where: {
      type: "SAIDA",
      status: "PAGO",
      OR: [
        {
          competenceMonth,
        },
        {
          paidAt: {
            gte: start,
            lt: end,
          },
        },
      ],
    },
    include: {
      category: true,
    },
    orderBy: {
      paidAt: "desc",
    },
  });

  const fixedCosts = await prisma.fixedCost.findMany({
    where: {
      active: true,
    },
    include: {
      category: true,
    },
    orderBy: {
      dueDay: "asc",
    },
  });

  const salaries = await prisma.employeeSalary.findMany({
    where: {
      active: true,
    },
    include: {
      category: true,
    },
    orderBy: {
      employeeName: "asc",
    },
  });

  const advances = await prisma.proLaboreAdvance.findMany({
    where: {
      competenceMonth,
    },
    include: {
      manager: {
        select: {
          id: true,
          name: true,
          email: true,
        },
      },
    },
    orderBy: {
      paidAt: "desc",
    },
  });

  // Compatibilidade histórica explícita: linhas anteriores à 2C1 podem não ter
  // a coluna canônica preenchida. Novos escritores sempre gravam amountCents.
  const entradasRecebidasCents = sumOperationalMoney(receivedTransactions, {
    legacyClassification: "LEGACY_CONFIRMED",
    label: "Entrada recebida",
  });
  const saidasPagasCents = sumOperationalMoney(paidExpenses, {
    legacyClassification: "LEGACY_CONFIRMED",
    label: "Saída paga",
  });
  const custosFixosCents = sumOperationalMoney(fixedCosts, {
    legacyClassification: "LEGACY_CONFIRMED",
    label: "Custo fixo",
  });
  const salariosCents = sumOperationalMoney(salaries, {
    legacyClassification: "LEGACY_CONFIRMED",
    label: "Salário",
  });
  const adiantamentosCents = sumOperationalMoney(advances, {
    legacyClassification: "LEGACY_CONFIRMED",
    label: "Adiantamento de pró-labore",
  });

  const baseLiquidaCents = assertMoneyCents(
    entradasRecebidasCents - custosFixosCents - salariosCents -
    saidasPagasCents - adiantamentosCents
  );
  const caixaEmpresaCents = baseLiquidaCents > 0
    ? applyRateCents(baseLiquidaCents, percentToBasisPoints(cashSetting.cashPercent))
    : assertMoneyCents(0);
  const proLaboreDistribuivelCents = assertMoneyCents(
    Math.max(0, baseLiquidaCents - caixaEmpresaCents)
  );

  const proLaboreAllocation = allocateProLabore(proLaboreDistribuivelCents, managers);
  const proLaboreIndividualCents = proLaboreAllocation.uniformShareCents;

  const managerAdvanceMap = new Map<number, number>();

  advances.forEach((advance) => {
    managerAdvanceMap.set(
      advance.managerUserId,
      (managerAdvanceMap.get(advance.managerUserId) || 0) +
        confirmedHistoricalAmountCents(advance, "Adiantamento de pró-labore")
    );
  });

  const managersProLabore = managers.map((manager) => {
    const advanceAmountCents = managerAdvanceMap.get(manager.id) || 0;
    const managerProLaboreCents = proLaboreAllocation.shares.get(manager.id) ?? 0;

    return {
      managerId: manager.id,
      managerName: manager.name,
      managerEmail: manager.email,
      proLaboreBrutoCents: managerProLaboreCents,
      adiantamentosCents: advanceAmountCents,
      proLaboreLiquidoCents: Math.max(0, managerProLaboreCents - advanceAmountCents),
      // LEGACY: propriedades em reais mantidas temporariamente para o frontend atual.
      proLaboreBruto: legacyDecimalReais(managerProLaboreCents),
      adiantamentos: legacyDecimalReais(advanceAmountCents),
      proLaboreLiquido: legacyDecimalReais(
        Math.max(0, managerProLaboreCents - advanceAmountCents)
      ),
    };
  });

  const currentManager = currentUserId
    ? managersProLabore.find((item) => item.managerId === currentUserId)
    : null;

  return {
    competenceMonth,
    cashPercent: cashSetting.cashPercent,
    managersCount: managers.length,

    entradasRecebidasCents,
    custosFixosCents,
    salariosCents,
    saidasPagasCents,
    adiantamentosCents,
    baseLiquidaCents,
    caixaEmpresaCents,
    proLaboreDistribuivelCents,
    proLaboreIndividualCents,

    // LEGACY: reais derivados na fronteira para compatibilidade temporária.
    entradasRecebidas: legacyDecimalReais(entradasRecebidasCents),
    custosFixos: legacyDecimalReais(custosFixosCents),
    salarios: legacyDecimalReais(salariosCents),
    saidasPagas: legacyDecimalReais(saidasPagasCents),
    adiantamentos: legacyDecimalReais(adiantamentosCents),
    baseLiquida: legacyDecimalReais(baseLiquidaCents),
    caixaEmpresa: legacyDecimalReais(caixaEmpresaCents),
    proLaboreDistribuivel: legacyDecimalReais(proLaboreDistribuivelCents),
    proLaboreIndividual: proLaboreIndividualCents == null ? null : legacyDecimalReais(proLaboreIndividualCents),

    currentManager,
    managersProLabore,

    extracts: {
      companyCash: [
        ...receivedTransactions.map((item) => ({
          type: "ENTRADA",
          label: item.description,
          amountCents: confirmedHistoricalAmountCents(item, "Entrada recebida"),
          amount: legacyDecimalReais(
            confirmedHistoricalAmountCents(item, "Entrada recebida")
          ),
          date: item.paidAt || item.dueDate,
          category: item.category?.name || "Receita",
          clientName: item.clientName || item.protocol?.client?.name || null,
          protocolNumber: item.protocol?.protocolNumber || null,
        })),
        ...fixedCosts.map((item) => ({
          type: "CUSTO_FIXO",
          label: item.description,
          amountCents: -confirmedHistoricalAmountCents(item, "Custo fixo"),
          amount: legacyDecimalReais(
            -confirmedHistoricalAmountCents(item, "Custo fixo")
          ),
          date: null,
          category: item.category?.name || "Custo fixo",
          clientName: null,
          protocolNumber: null,
        })),
        ...salaries.map((item) => ({
          type: "SALARIO",
          label: item.employeeName,
          amountCents: -confirmedHistoricalAmountCents(item, "Salário"),
          amount: legacyDecimalReais(
            -confirmedHistoricalAmountCents(item, "Salário")
          ),
          date: null,
          category: item.category?.name || "Salário",
          clientName: null,
          protocolNumber: null,
        })),
        ...paidExpenses.map((item) => ({
          type: "SAIDA",
          label: item.description,
          amountCents: -confirmedHistoricalAmountCents(item, "Saída paga"),
          amount: legacyDecimalReais(
            -confirmedHistoricalAmountCents(item, "Saída paga")
          ),
          date: item.paidAt || item.dueDate,
          category: item.category?.name || "Saída",
          clientName: item.clientName || null,
          protocolNumber: null,
        })),
        ...advances.map((item) => ({
          type: "ADIANTAMENTO_PRO_LABORE",
          label: item.description || `Adiantamento - ${item.manager.name}`,
          amountCents: -confirmedHistoricalAmountCents(
            item,
            "Adiantamento de pró-labore"
          ),
          amount: legacyDecimalReais(
            -confirmedHistoricalAmountCents(item, "Adiantamento de pró-labore")
          ),
          date: item.paidAt,
          category: "Adiantamento de pró-labore",
          clientName: item.manager.name,
          protocolNumber: null,
        })),
      ],

      advances,
    },
  };
}

function getCompetenceMonth(value?: string) {
  return value && /^\d{4}-\d{2}$/.test(value)
    ? value
    : new Date().toISOString().slice(0, 7);
}

function getMonthRange(month: string) {
  const [year, monthNumber] = month.split("-").map(Number);

  const start = new Date(year, monthNumber - 1, 1, 0, 0, 0);
  const end = new Date(year, monthNumber, 1, 0, 0, 0);

  return { start, end };
}


function getCurrentCompetenceMonth() {
  return new Date().toISOString().slice(0, 7);
}

function getCompetenceMonthFromDate(value?: string | Date | null) {
  if (!value) return getCurrentCompetenceMonth();

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return getCurrentCompetenceMonth();
  }

  return date.toISOString().slice(0, 7);
}

function getFinanceMonth(req: any) {
  const month = req.query.month;

  if (month && /^\d{4}-\d{2}$/.test(String(month))) {
    return String(month);
  }

  return getCurrentCompetenceMonth();
}

type FinanceProtectionState = {
  status: string;
  paidAt?: Date | string | null;
  paymentConfirmedAt?: Date | string | null;
  billingCharge?: { status: string; paidAt?: Date | string | null } | null;
  providerChargeId?: string | null;
  providerTxId?: string | null;
  chargeStatus?: string | null;
  chargeCreatedAt?: Date | string | null;
  chargeExpiresAt?: Date | string | null;
};

function isFinancialTransactionConsolidated(transaction: FinanceProtectionState) {
  return transaction.status === "PAGO" ||
    transaction.paidAt != null ||
    transaction.paymentConfirmedAt != null ||
    transaction.billingCharge?.status === "PAGA" ||
    transaction.billingCharge?.paidAt != null;
}

function hasFinanceBankEvidence(transaction: FinanceProtectionState) {
  // PENDING é apenas preparação local. ERROR pode ser falha após emissão
  // remota; qualquer outro estado exige conciliação antes de mutações.
  return Boolean(transaction.providerChargeId || transaction.providerTxId ||
    transaction.chargeCreatedAt || transaction.chargeExpiresAt ||
    (transaction.chargeStatus && transaction.chargeStatus !== "PENDING"));
}

function financeRelationUpdate(value: unknown) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  return Number(value);
}

function toIntMoney(value: any) {
  if (value === null || value === undefined || value === "") return 0;
  return Math.round(Number(value));
}

/*
 * FinancialTransaction mantém a unidade histórica atual
 * utilizada pela interface financeira.
 *
 * A conversão para centavos ocorre na borda bancária.
 */
function normalizeNullableDate(value: any) {
  if (!value) return null;

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return null;

  return date;
}

function addFinanceMonths(baseDate: Date, monthsToAdd: number) {
  /*
   * Mantém o dia de vencimento sempre que possível.
   *
   * Exemplo:
   * 20/08 -> 20/09 -> 20/10
   *
   * Para datas como 31/01, quando o mês seguinte não possui
   * dia 31, utiliza o último dia válido daquele mês.
   */
  const originalDay = baseDate.getUTCDate();

  const target = new Date(
    Date.UTC(
      baseDate.getUTCFullYear(),
      baseDate.getUTCMonth() + monthsToAdd,
      1,
      12,
      0,
      0
    )
  );

  const lastDay = new Date(
    Date.UTC(
      target.getUTCFullYear(),
      target.getUTCMonth() + 1,
      0,
      12,
      0,
      0
    )
  ).getUTCDate();

  target.setUTCDate(
    Math.min(originalDay, lastDay)
  );

  return target;
}

function financeCompetenceFromDate(date: Date) {
  const year = date.getUTCFullYear();

  const month = String(
    date.getUTCMonth() + 1
  ).padStart(2, "0");

  return `${year}-${month}`;
}

function buildFinancialWhere(req: any) {
  const { type, status, categoryId, source, search } = req.query;
  const competenceMonth = getFinanceMonth(req);

  const where: any = {
    competenceMonth,
  };

  if (type) {
    where.type = String(type);
  }

  if (status) {
    where.status = String(status);
  }

  if (source) {
    where.source = String(source);
  }

  if (categoryId) {
    where.categoryId = Number(categoryId);
  }

  if (search) {
    const text = String(search);

    where.OR = [
      {
        description: {
          contains: text,
        },
      },
      {
        notes: {
          contains: text,
        },
      },
      {
        clientName: {
          contains: text,
        },
      },
    ];
  }

  return where;
}

function categoryTypeFromTransactionType(type: string) {
  return type === "ENTRADA" || type === "PARCELA" ? "RECEITA" : "DESPESA";
}


// ==========================================================
// FINANCEIRO V2 — AUTO CHARGE BB PIX — START
// ==========================================================

type FinanceAutoChargeSettingsPayload = {
  enabled?: boolean;
  issueDaysBeforeDue?: number;
  firstNoticeDaysBeforeDue?: number;
  secondNoticeDaysBeforeDue?: number;
  sendDueDateNotice?: boolean;
  overdueNoticeDaysAfterDue?: number;
  overdueNoticeRepeatEveryDays?: number;
  overdueNoticeMaxCount?: number;
  sendEmail?: boolean;
  sendWhatsapp?: boolean;
  defaultFiscalMode?: "NOTA_FISCAL_ANTES" | "RECIBO_POSTERIOR";

  schedulerTimeZone?: string;
  chargeRunHour?: number;
  chargeRunMinute?: number;
  noticeRunHour?: number;
  noticeRunMinute?: number;
};

function clampAutoChargeInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number
) {
  const parsed = Number(value);

  if (!Number.isFinite(parsed)) {
    return fallback;
  }

  return Math.max(
    min,
    Math.min(
      max,
      Math.trunc(parsed)
    )
  );
}

function normalizeFinanceSchedulerTimeZone(
  value: unknown,
  fallback: string
) {
  const candidate =
    String(
      value ||
      fallback ||
      "America/Belem"
    ).trim();

  try {
    new Intl.DateTimeFormat(
      "en-US",
      {
        timeZone:
          candidate,
      }
    ).format(new Date());

    return candidate;
  } catch {
    return fallback ||
      "America/Belem";
  }
}


/**
 * Fila única no processo: avisos e emissões nunca rodam em paralelo
 * (cron a cada 5 min + botões manuais). Quem chega depois espera o
 * anterior terminar e então vê o que já foi enviado.
 */
let financeJobQueue: Promise<unknown> = Promise.resolve();

function runFinanceJobSerialized<T>(job: () => Promise<T>): Promise<T> {
  const next = financeJobQueue.then(job, job);
  financeJobQueue = next.catch(() => undefined);
  return next;
}

async function getFinanceAutoChargeSettings() {
  return prisma.financeAutoChargeSettings.upsert({
    where: {
      id: 1,
    },

    create: {
      id: 1,
    },

    update: {},
  });
}


type FinanceAutoChargeResult = {
  transactionId: number;
  status:
    | "CREATED"
    | "RECOVERED"
    | "DRY_RUN"
    | "SKIPPED"
    | "ERROR";
  reason?: string;
  txid?: string | null;

  initialEmailStatus?:
    | "ACCEPTED_BY_SMTP"
    | "SKIPPED"
    | "ERROR";

  initialEmailReason?: string;
};

type FinanceInitialChargeEmailResult = {
  status:
    | "ACCEPTED_BY_SMTP"
    | "SKIPPED"
    | "ERROR";

  reason?: string;

  messageId?: string | null;

  accepted?: unknown[];
  rejected?: unknown[];
};

function normalizeFinanceDocument(
  value?: string | null
) {
  return String(value || "")
    .replace(/\D/g, "");
}

function isValidFinancePixDocument(
  value?: string | null
) {
  const document =
    normalizeFinanceDocument(value);

  /*
   * CPF/CNPJ utilizado como devedor no Pix.
   *
   * Não basta possuir 11 ou 14 dígitos:
   * validamos também os dígitos verificadores para impedir
   * que um documento estruturalmente inválido chegue ao BB.
   */
  if (/^(\d)\1+$/.test(document)) {
    return false;
  }

  const calculateDigit = (
    digits: string,
    weights: number[]
  ) => {
    const sum = digits
      .split("")
      .reduce(
        (total, digit, index) =>
          total +
          Number(digit) *
            weights[index],
        0
      );

    const remainder = sum % 11;

    return remainder < 2
      ? 0
      : 11 - remainder;
  };

  if (document.length === 11) {
    const first = calculateDigit(
      document.slice(0, 9),
      [10, 9, 8, 7, 6, 5, 4, 3, 2]
    );

    if (first !== Number(document[9])) {
      return false;
    }

    const second = calculateDigit(
      document.slice(0, 10),
      [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]
    );

    return second === Number(document[10]);
  }

  if (document.length === 14) {
    const first = calculateDigit(
      document.slice(0, 12),
      [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
    );

    if (first !== Number(document[12])) {
      return false;
    }

    const second = calculateDigit(
      document.slice(0, 13),
      [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
    );

    return second === Number(document[13]);
  }

  return false;
}

/*
 * TXID BB:
 * - somente alfanumérico
 * - entre 26 e 35 caracteres
 *
 * O ID da transação é incluído para facilitar
 * rastreabilidade e idempotência.
 */
function generateFinanceBbPixTxid(
  transactionId: number,
  revision = 0
) {
  /*
   * TXID determinístico por lançamento + revisão:
   *
   * Revisão 0 preserva EXATAMENTE o formato legado:
   * AMAZONIKAFIN + ID com 14 caracteres.
   *
   * Revisões posteriores são usadas somente quando uma
   * CobV anterior foi formalmente removida/cancelada:
   *
   * R01, R02, R03...
   *
   * Isso mantém idempotência dentro da mesma emissão e,
   * ao mesmo tempo, permite reemitir uma nova CobV após
   * cancelamento administrativo da cobrança anterior.
   */
  if (
    !Number.isInteger(revision) ||
    revision < 0 ||
    revision > 99
  ) {
    throw new Error(
      "Revisão do TXID financeiro inválida."
    );
  }

  const baseTxid =
    `AMAZONIKAFIN${String(transactionId).padStart(14, "0")}`
      .replace(/[^A-Z0-9]/gi, "")
      .toUpperCase();

  const revisionSuffix =
    revision === 0
      ? ""
      : `R${String(revision).padStart(2, "0")}`;

  const txid =
    `${baseTxid}${revisionSuffix}`;

  if (
    txid.length < 26 ||
    txid.length > 35
  ) {
    throw new Error(
      "Não foi possível gerar TXID financeiro determinístico válido."
    );
  }

  return txid;
}

function financeDateOnly(
  value: Date
) {
  return value
    .toISOString()
    .slice(0, 10);
}

function financeAddDays(
  date: Date,
  days: number
) {
  const result =
    new Date(date);

  result.setUTCDate(
    result.getUTCDate() +
      days
  );

  return result;
}

function financeTodayDateOnly() {
  /*
   * O Financeiro trabalha com vencimentos sem horário.
   * Mantemos YYYY-MM-DD para evitar divergência visual
   * entre UTC e America/Belem.
   */
  return new Intl.DateTimeFormat(
    "en-CA",
    {
      timeZone:
        "America/Belem",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }
  ).format(
    new Date()
  );
}

function financeDaysBetween(
  fromDateOnly: string,
  toDateOnly: string
) {
  const from =
    new Date(
      `${fromDateOnly}T12:00:00Z`
    );

  const to =
    new Date(
      `${toDateOnly}T12:00:00Z`
    );

  return Math.round(
    (
      to.getTime() -
      from.getTime()
    ) /
      86_400_000
  );
}

/*
 * ======================================================
 * COBRANÇA AO CLIENTE POR WHATSAPP (OpenWA)
 * ======================================================
 *
 * Liga com "Enviar avisos por WhatsApp" nas configurações da
 * automação financeira. Respeita FINANCE_AUTOMATION_TEST_CLIENT_IDS:
 * com a trava ativa, só os clientes de teste recebem.
 * Cada aviso tem uma chave única, então nunca sai repetido.
 */
type ClientBillingWhatsAppKind =
  | "NEW_CHARGE"
  | "PAYMENT_CONFIRMED"
  | `NOTICE_${string}`;

function firstNameOf(name?: string | null) {
  return String(name || "").trim().split(/\s+/)[0] || "cliente";
}

function clientBillingWhatsAppText(params: {
  kind: ClientBillingWhatsAppKind;
  clientName: string;
  description: string;
  amountText: string;
  dueDateText: string;
  publicUrl: string;
  companyName: string;
  daysUntilDue?: number | null;
  serviceName?: string | null;
}) {
  const hello = `Olá, ${firstNameOf(params.clientName)}!`;
  const footer = `\n\n${params.companyName}`;
  const what = params.serviceName ? `*${params.serviceName}*` : `*${params.description}*`;

  if (params.kind === "PAYMENT_CONFIRMED") {
    return `${hello} Recebemos o seu pagamento de *${params.amountText}* referente a ${what}. Obrigado!\n\nO recibo em PDF segue nesta conversa e também está disponível em:\n${params.publicUrl}${footer}`;
  }

  const details = `${params.serviceName ? `Serviço: *${params.serviceName}*` : `*${params.description}*`}\nValor: *${params.amountText}*\nVencimento: *${params.dueDateText}*\n\nPague por Pix pelo QR Code, pelo código abaixo ou pelo link:\n${params.publicUrl}`;

  if (params.kind === "NEW_CHARGE") {
    return `${hello} Emitimos a sua cobrança:\n\n${details}${footer}`;
  }

  const days = params.daysUntilDue ?? null;
  let intro = "Lembrete da sua cobrança:";

  if (params.kind.includes("NO_DIA")) intro = "Sua cobrança vence *hoje*:";
  else if (params.kind.includes("ANTES") && days !== null && days > 0)
    intro = `Lembrete: sua cobrança vence em ${days} dia${days > 1 ? "s" : ""}:`;
  else if (days !== null && days < 0)
    intro = "Consta em aberto a cobrança abaixo. Se já pagou, desconsidere esta mensagem:";

  return `${hello} ${intro}\n\n${details}${footer}`;
}

/** Card em imagem da cobrança, com o mesmo conteúdo do texto. */
function clientBillingWhatsAppCard(params: {
  kind: ClientBillingWhatsAppKind;
  clientName: string;
  description: string;
  amountText: string;
  dueDateText: string;
  paidAtText?: string | null;
  publicUrl: string;
  companyName: string;
  daysUntilDue?: number | null;
  qrDataUri?: string | null;
  serviceName?: string | null;
}): { card: CardSpec; caption: string } {
  const hello = `Olá, ${firstNameOf(params.clientName)}!`;
  const boxTitle = params.serviceName || params.description;

  if (params.kind === "PAYMENT_CONFIRMED") {
    return {
      card: {
        pill: "Pago",
        pillIcon: "check",
        tone: "green",
        titleLead: "Pagamento",
        titleAccent: "confirmado",
        boxTitle,
        boxSubtitle: "Obrigado! O recibo em PDF segue nesta conversa.",
        boxIcon: "check",
        rows: [
          { label: "Valor pago", value: params.amountText, icon: "money" },
          params.paidAtText ? { label: "Pago em", value: params.paidAtText, icon: "calendar" } : null,
          { label: "Recebido por", value: params.companyName, icon: "user" },
        ].filter(Boolean) as CardSpec["rows"],
        link: params.publicUrl,
      },
      caption: `${hello} Recebemos o seu pagamento de *${params.amountText}* referente a *${boxTitle}*. Obrigado!\nO recibo em PDF vem logo abaixo.`,
    };
  }

  const days = params.daysUntilDue ?? null;
  let tone: CardSpec["tone"] = "green";
  let pill = "Cobrança";
  let titleLead = "Cobrança";
  let titleAccent = "emitida";
  let intro = "Emitimos a sua cobrança.";

  if (params.kind !== "NEW_CHARGE") {
    if (params.kind.includes("NO_DIA")) {
      tone = "amber";
      pill = "Vence hoje";
      titleLead = "Sua cobrança";
      titleAccent = "vence hoje";
      intro = "Sua cobrança vence *hoje*.";
    } else if (days !== null && days < 0) {
      tone = "red";
      pill = "Em aberto";
      titleLead = "Cobrança";
      titleAccent = "em aberto";
      intro = "Consta em aberto a cobrança abaixo. Se já pagou, desconsidere.";
    } else {
      tone = "amber";
      pill = "Lembrete";
      titleLead = "Vence em";
      titleAccent = days !== null && days > 0 ? `${days} dia${days > 1 ? "s" : ""}` : "breve";
      intro = "Lembrete da sua cobrança.";
    }
  }

  return {
    card: {
      pill,
      pillIcon: params.kind === "NEW_CHARGE" ? "money" : tone === "red" ? "alert" : "clock",
      tone,
      titleLead,
      titleAccent,
      boxTitle,
      boxSubtitle: params.serviceName ? "Serviço contratado · pague por Pix" : `${params.companyName} · pague por Pix`,
      boxIcon: "money",
      rows: [
        { label: "Valor", value: params.amountText, icon: "money" },
        {
          label: "Vencimento",
          value: params.dueDateText,
          icon: "calendar",
          tone: tone === "green" ? undefined : tone,
        },
      ],
      qr: params.qrDataUri
        ? { dataUri: params.qrDataUri, label: "Pix: leia o QR Code ou use o código copia e cola" }
        : undefined,
      link: params.publicUrl,
    },
    caption: `${hello} ${intro}\n${params.serviceName ? "Serviço" : "Cobrança"}: *${boxTitle}*\nValor: *${params.amountText}* · vencimento *${params.dueDateText}*\n\nPara pagar, leia o QR Code ou copie o código Pix da próxima mensagem. Página da cobrança: ${params.publicUrl}`,
  };
}

async function sendClientBillingWhatsApp(params: {
  kind: ClientBillingWhatsAppKind;
  dedupeKey: string;
  clientId: number | null;
  transactionId: number | null;
  billingChargeId: number | null;
  phoneRaw: string | null | undefined;
  text: string;
  card?: CardSpec | null;
  caption?: string;
  /** Mensagem extra depois do card (ex.: Pix copia e cola). */
  followUpText?: string | null;
  /** Documento (PDF) enviado depois do card, ex.: recibo. */
  document?: (() => Promise<{ buffer: Buffer; fileName: string; caption?: string }>) | null;
}) {
  const testIds = financeAutomationTestClientIds();

  if (testIds && (!params.clientId || !testIds.includes(params.clientId))) {
    return { status: "SKIPPED", reason: "Cliente fora da lista de teste." };
  }

  const existing = await prisma.clientWhatsAppNotification.findUnique({
    where: { dedupeKey: params.dedupeKey },
  });

  if (existing) return { status: "SKIPPED", reason: "Aviso já enviado." };

  const failures = await prisma.clientWhatsAppNotification.count({
    where: { dedupeKey: { startsWith: `${params.dedupeKey}#FAIL` } },
  });

  if (failures >= 3) return { status: "SKIPPED", reason: "Desistiu após 3 falhas." };

  const phone = normalizeWhatsAppPhone(params.phoneRaw);

  const base = {
    clientId: params.clientId,
    transactionId: params.transactionId,
    billingChargeId: params.billingChargeId,
    kind: params.kind,
    phone: phone || "",
  };

  if (!phone) {
    await prisma.clientWhatsAppNotification.create({
      data: { ...base, dedupeKey: params.dedupeKey, status: "SKIPPED", errorText: "Cliente sem WhatsApp/telefone válido." },
    });
    return { status: "SKIPPED", reason: "Cliente sem WhatsApp." };
  }

  // Reserva a chave antes de enviar, para dois ciclos simultâneos
  // não mandarem a mesma mensagem duas vezes.
  let reservation: { id: number };
  try {
    reservation = await prisma.clientWhatsAppNotification.create({
      data: { ...base, dedupeKey: params.dedupeKey, status: "SENDING" },
    });
  } catch (error: any) {
    if (error?.code === "P2002") return { status: "SKIPPED", reason: "Aviso já enviado." };
    throw error;
  }

  const png = params.card ? tryRenderCardPng(params.card) : null;

  // Primeiro contato com este telefone: o cliente pode não ter o número da
  // Amazonika salvo e a conversa ainda não existe. Antes do card vai o texto
  // completo (quem é, serviço, valor, vencimento, link), para o aviso chegar
  // legível mesmo se a imagem não aparecer.
  let introSent = false;
  if (png) {
    const previous = await prisma.clientWhatsAppNotification.findFirst({
      where: { phone, status: "SENT", id: { not: reservation.id } },
      select: { id: true },
    });

    if (!previous) {
      const intro = await sendWhatsAppText(phone, params.text);
      introSent = intro.ok;
      if (intro.ok) await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }

  const result = png
    ? // Se o texto completo acabou de ir, o card vai sem repetir a legenda.
      await sendWhatsAppImage(phone, png, introSent ? "" : params.caption || params.text, params.text)
    : await sendWhatsAppText(phone, params.text);

  let followUpError: string | null = null;

  if (result.ok && params.followUpText) {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const followUp = await sendWhatsAppText(phone, params.followUpText).catch((error: any) => ({
      ok: false,
      error: error?.message || String(error),
    }));
    if (!followUp.ok) {
      followUpError = followUp.error || "Falha ao enviar a mensagem seguinte.";
      console.error("Pix copia e cola por WhatsApp não enviado:", followUpError);
    }
  }

  let documentError: string | null = null;

  if (result.ok && params.document) {
    try {
      const doc = await params.document();
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const sentDoc = await sendWhatsAppDocument(phone, doc.buffer, doc.fileName, doc.caption || "");
      if (!sentDoc.ok) documentError = sentDoc.error || "Falha ao enviar o PDF.";
    } catch (error: any) {
      documentError = error?.message || String(error);
    }

    if (documentError) console.error("Recibo por WhatsApp não enviado:", documentError);
  }

  if (result.ok) {
    await prisma.clientWhatsAppNotification.update({
      where: { id: reservation.id },
      data: {
        status: "SENT",
        messageId: result.messageId || null,
        errorText:
          [
            introSent ? "Primeiro contato: texto enviado antes do card." : null,
            followUpError ? `Card enviado; mensagem seguinte falhou: ${followUpError}` : null,
            documentError ? `Card enviado; PDF falhou: ${documentError}` : null,
          ]
            .filter(Boolean)
            .join(" ")
            .slice(0, 500) || null,
      },
    });
    return { status: "SENT" };
  }

  if (result.skipped) {
    // WhatsApp desligado: libera a chave para enviar quando religar.
    await prisma.clientWhatsAppNotification.delete({ where: { id: reservation.id } });
    return { status: "SKIPPED", reason: result.error };
  }

  await prisma.clientWhatsAppNotification.update({
    where: { id: reservation.id },
    data: {
      dedupeKey: `${params.dedupeKey}#FAIL${failures + 1}`,
      status: "FAILED",
      errorText: result.error || null,
    },
  });

  return { status: "FAILED", reason: result.error };
}

/** Monta e envia o WhatsApp de uma cobrança (nova, aviso ou pagamento). */
async function notifyClientBillingWhatsApp(
  transactionId: number,
  kind: ClientBillingWhatsAppKind,
  extra: {
    dedupeSuffix?: string;
    daysUntilDue?: number | null;
    confirmationSource?: "BANCO_DO_BRASIL" | "MANUAL";
  } = {}
) {
  try {
    const settings = await getFinanceAutoChargeSettings();

    if (!settings.sendWhatsapp) return { status: "SKIPPED", reason: "WhatsApp desligado na automação." };

    const transaction = await prisma.financialTransaction.findUnique({
      where: { id: transactionId },
      include: {
        client: true,
        billingCharge: { include: { client: true } },
        catalogService: { select: { name: true } },
        protocol: { select: { serviceType: { select: { name: true } } } },
        proposal: { select: { title: true } },
      },
    });

    const charge = transaction?.billingCharge;
    const client = transaction?.client || charge?.client || null;

    if (!transaction || !charge || !client) return { status: "SKIPPED", reason: "Sem cobrança ou cliente." };

    const company = await getCompanySettings();
    const cents = charge.paidAmountCents ?? charge.amountCents ?? transaction.amountCents ?? 0;
    const dueDate = transaction.dueDate || charge.dueDate || null;

    const fields = {
      kind,
      clientName: client.name,
      description: charge.description || transaction.description,
      amountText: formatCurrencyBRFromCents(cents),
      dueDateText: dueDate ? formatDueDateBR(dueDate) : "-",
      publicUrl: getChargeShortUrl(charge),
      companyName: company.companyName || "Amazonika Engenharia",
      daysUntilDue: extra.daysUntilDue,
      serviceName:
        transaction.catalogService?.name ||
        transaction.protocol?.serviceType?.name ||
        transaction.proposal?.title ||
        null,
    };
    const text = clientBillingWhatsAppText(fields);

    const pixCode = kind === "PAYMENT_CONFIRMED" ? null : charge.pixCopyPaste || null;
    const qrDataUri = pixCode
      ? await QRCode.toDataURL(pixCode, { margin: 1, width: 680, errorCorrectionLevel: "M" }).catch(() => null)
      : null;
    const { card, caption } = clientBillingWhatsAppCard({
      ...fields,
      paidAtText: charge.paidAt
        ? new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Belem", dateStyle: "short", timeStyle: "short" }).format(charge.paidAt)
        : null,
      qrDataUri,
    });

    return await sendClientBillingWhatsApp({
      kind,
      dedupeKey: `${kind}:${charge.id}:${charge.txid || "sem-txid"}${extra.dedupeSuffix ? `:${extra.dedupeSuffix}` : ""}`,
      clientId: client.id,
      transactionId: transaction.id,
      billingChargeId: charge.id,
      phoneRaw: client.whatsapp || client.phone,
      text,
      card,
      caption,
      followUpText: pixCode,
      document:
        kind === "PAYMENT_CONFIRMED"
          ? async () => {
              const receipt = await generateFinanceReceiptPdfOnce(
                transaction,
                charge,
                extra.confirmationSource || (charge.txid ? "BANCO_DO_BRASIL" : "MANUAL")
              );
              return {
                buffer: fs.readFileSync(receipt.filePath),
                fileName: `Recibo ${receipt.fileName}`,
                caption: `Recibo de pagamento - ${fields.serviceName || fields.description}`,
              };
            }
          : null,
    });
  } catch (error: any) {
    console.error("Falha no WhatsApp de cobrança:", error?.message || error);
    return { status: "FAILED", reason: error?.message || String(error) };
  }
}

/**
 * Avisos de vencimento por WhatsApp. Roda antes dos avisos por e-mail
 * (que atualizam lastNotificationAt) para enxergar a mesma janela.
 */
async function processFinanceClientWhatsAppNotices() {
  const settings = await getFinanceAutoChargeSettings();

  if (!settings.enabled || !settings.sendWhatsapp) {
    return { executed: false, reason: "WhatsApp de cobrança desligado." };
  }

  const today = new Date();
  const transactions = await prisma.financialTransaction.findMany({
    where: {
      type: { in: ["ENTRADA", "PARCELA"] },
      status: "PENDENTE",
      autoChargeEnabled: true,
      ...financeAutomationClientFilter(),
      dueDate: { not: null },
      billingCharge: { is: { status: { in: ["EMITIDA", "ENVIADA", "VENCIDA"] }, txid: { not: null } } },
    },
    select: {
      id: true,
      dueDate: true,
      lastNotificationAt: true,
      notificationCount: true,
      overdueNotificationCount: true,
      emailNotificationEnabled: true,
      client: { select: { email: true } },
      billingCharge: { select: { createdAt: true, initialEmailSentAt: true, client: { select: { email: true } } } },
    },
  });

  let sent = 0;
  let failed = 0;

  for (const transaction of transactions) {
    const noticeType = resolveFinanceNoticeType({
      today,
      dueDate: transaction.dueDate!,
      lastNotificationAt: transaction.lastNotificationAt,
      notificationCount: transaction.overdueNotificationCount || 0,
      settings,
    });

    if (!noticeType) continue;

    // A cobrança nova saiu hoje: não repete como lembrete no mesmo dia.
    if (financeChargeFirstSentToday(transaction.billingCharge, today)) continue;

    // Mesmo caso pelo registro do WhatsApp: "Cobrança emitida" já saiu hoje.
    const newChargeToday = await prisma.clientWhatsAppNotification.count({
      where: {
        transactionId: transaction.id,
        kind: "NEW_CHARGE",
        status: { in: ["SENT", "SENDING"] },
        createdAt: { gte: startOfLocalDay(today) },
      },
    });
    if (newChargeToday > 0) continue;

    const result = await notifyClientBillingWhatsApp(transaction.id, `NOTICE_${noticeType}`, {
      dedupeSuffix: formatDateOnly(today),
      daysUntilDue: dateDiffInDays(today, transaction.dueDate!),
    });

    if (result.status === "SENT") {
      sent += 1;

      /*
       * Quando o e-mail não vai sair (sem e-mail, e-mail desligado),
       * o WhatsApp é quem registra o aviso. Sem isso o contador de
       * atraso nunca anda e o aviso de atraso repete todo dia.
       */
      const hasEmail = Boolean(transaction.client?.email || transaction.billingCharge?.client?.email);
      const emailWillSend = settings.sendEmail && transaction.emailNotificationEnabled !== false && hasEmail;

      if (!emailWillSend) {
        await prisma.financialTransaction.update({
          where: { id: transaction.id },
          data: {
            lastNotificationAt: today,
            notificationCount: { increment: 1 },
            ...(noticeType === "AVISO_APOS_VENCIMENTO" || noticeType === "REPETICAO_AVISO_ATRASO"
              ? { overdueNotificationCount: { increment: 1 } }
              : {}),
          },
        }).catch(() => undefined);
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    if (result.status === "FAILED") failed += 1;
  }

  return { executed: true, checked: transactions.length, sent, failed };
}

const FINANCE_INITIAL_EMAIL_LEASE_MS = 5 * 60 * 1000;

async function sendFinanceInitialChargeEmail(
  transactionId: number
): Promise<FinanceInitialChargeEmailResult> {
  const transaction =
    await prisma.financialTransaction.findUnique({
      where: {
        id:
          transactionId,
      },

      include: {
        client:
          true,

        billingCharge: {
          include: {
            client:
              true,
          },
        },
      },
    });

  if (!transaction) {
    return {
      status:
        "SKIPPED",

      reason:
        "Lançamento financeiro não encontrado.",
    };
  }

  const charge =
    transaction.billingCharge;

  if (!charge) {
    return {
      status:
        "SKIPPED",

      reason:
        "Cobrança bancária ainda não vinculada ao lançamento.",
    };
  }

  // WhatsApp da nova cobrança (independe do e-mail; tem chave própria).
  void notifyClientBillingWhatsApp(transaction.id, "NEW_CHARGE");

  /*
   * Idempotência:
   *
   * Se o SMTP já aceitou o envio inicial anteriormente,
   * nunca reenviamos automaticamente a mesma mensagem.
   */
  if (charge.initialEmailSentAt) {
    return {
      status:
        "SKIPPED",

      reason:
        "Envio inicial já aceito anteriormente pelo servidor SMTP.",

      messageId:
        charge.initialEmailMessageId,
    };
  }

  const settings =
    await getFinanceAutoChargeSettings();

  if (!settings.sendEmail) {
    return {
      status:
        "SKIPPED",

      reason:
        "Envio automático de e-mail está desativado nas configurações.",
    };
  }

  if (
    transaction.emailNotificationEnabled ===
    false
  ) {
    return {
      status:
        "SKIPPED",

      reason:
        "E-mail automático está desativado para este lançamento.",
    };
  }

  const client =
    transaction.client ||
    charge.client ||
    null;

  const attemptedAt =
    new Date();

  /*
   * A partir daqui existe uma tentativa operacional real.
   */
  const registerFailure =
    async (
      message: string,
      accepted: unknown[] = [],
      rejected: unknown[] = []
    ) => {
      await prisma.billingCharge.update({
        where: {
          id:
            charge.id,
        },

        data: {
          initialEmailLastAttemptAt:
            attemptedAt,

          initialEmailAttemptCount: {
            increment:
              1,
          },

          initialEmailAcceptedJson:
            safeJson(
              accepted
            ),

          initialEmailRejectedJson:
            safeJson(
              rejected
            ),

          initialEmailError:
            message.slice(
              0,
              2000
            ),
        },
      });

      await prisma.auditLog.create({
        data: {
          userId:
            null,

          userName:
            "SIS Amazonika",

          userEmail:
            null,

          userRole:
            "SYSTEM",

          action:
            "FINANCE_INITIAL_CHARGE_EMAIL_ERROR",

          entity:
            "BillingCharge",

          entityId:
            String(
              charge.id
            ),

          description:
            `Falha no envio inicial da cobrança do lançamento financeiro ${transaction.id}.`,

          metadata:
            JSON.stringify({
              transactionId:
                transaction.id,

              billingChargeId:
                charge.id,

              error:
                message,

              accepted,

              rejected,
            }),
        },
      }).catch(
        () => undefined
      );
    };

  if (!client?.email) {
    const message =
      "Cliente sem e-mail cadastrado.";

    await registerFailure(
      message
    );

    return {
      status:
        "ERROR",

      reason:
        message,
    };
  }

  /*
   * Reserva o envio inicial: só quem conseguir marcar a tentativa
   * envia. Evita dois e-mails de "Nova cobrança" quando a emissão
   * roda duas vezes ao mesmo tempo (cron + emissão manual).
   */
  const claim =
    await prisma.billingCharge.updateMany({
      where: {
        id:
          charge.id,
        initialEmailSentAt:
          null,
        OR: [
          { initialEmailLastAttemptAt: null },
          {
            initialEmailLastAttemptAt: {
              lt: new Date(attemptedAt.getTime() - FINANCE_INITIAL_EMAIL_LEASE_MS),
            },
          },
        ],
      },
      data: {
        initialEmailLastAttemptAt:
          attemptedAt,
      },
    });

  if (claim.count === 0) {
    return {
      status:
        "SKIPPED",

      reason:
        "Envio inicial já em andamento ou tentado há poucos minutos.",
    };
  }

  try {
    const transporter =
      await createTransporterFromSettings();

    if (!transporter) {
      const message =
        "SMTP não configurado para envio da cobrança.";

      await registerFailure(
        message
      );

      return {
        status:
          "ERROR",

        reason:
          message,
      };
    }

    const company =
      await getCompanySettings();

    const smtp =
      await getSmtpSettings();

    const publicUrl =
      getChargePublicUrl(
        charge
      );

    const amount =
      formatCurrencyBRFromCents(
        requireCanonicalCents(
          charge.amountCents,
          "Valor da cobrança inicial"
        )
      );

    const dueDate =
      formatDueDateBR(
        charge.dueDate
      );

    const subject =
      `Nova cobrança - ${
        company.companyName ||
        "Amazonika Engenharia"
      }`;

    const html =
      buildEmailLayout(
        `
          <p>
            Prezado(a)
            <strong>${escapeHtml(client.name)}</strong>,
          </p>

          <p>
            Uma nova cobrança está disponível para pagamento.
          </p>

          <p>
            <strong>Cobrança:</strong>
            ${escapeHtml(charge.description)}
          </p>

          <p>
            <strong>Valor:</strong>
            ${escapeHtml(amount)}
          </p>

          <p>
            <strong>Vencimento:</strong>
            ${escapeHtml(dueDate)}
          </p>

          <p style="text-align:center;margin:28px 0;">
            <a
              href="${escapeHtml(publicUrl)}"
              style="
                display:inline-block;
                background:#0f4f3a;
                color:#ffffff;
                text-decoration:none;
                padding:14px 24px;
                border-radius:999px;
                font-weight:bold;
              "
            >
              Acessar cobrança
            </a>
          </p>

          <p style="font-size:13px;color:#66766e;">
            A aceitação desta mensagem pelo servidor de e-mail
            não representa confirmação de leitura pelo destinatário.
          </p>
        `,
        {
          eyebrow:
            "Financeiro",

          title:
            "Nova cobrança disponível",

          subtitle:
            company.companyName ||
            "Amazonika Engenharia",
        }
      );

    const info =
      await transporter.sendMail({
        from:
          smtp.smtpFrom,

        to:
          client.email,

        subject,

        html,

      attachments:
        getEmailImageAttachments(),
      });

    const accepted =
      Array.isArray(
        info.accepted
      )
        ? info.accepted
        : [];

    const rejected =
      Array.isArray(
        info.rejected
      )
        ? info.rejected
        : [];

    /*
     * O SMTP precisa realmente aceitar ao menos um
     * destinatário. Apenas receber messageId não basta.
     */
    if (
      accepted.length === 0
    ) {
      const message =
        rejected.length > 0
          ? "Servidor SMTP rejeitou o destinatário."
          : "Servidor SMTP não confirmou aceitação do destinatário.";

      await registerFailure(
        message,
        accepted,
        rejected
      );

      return {
        status:
          "ERROR",

        reason:
          message,

        messageId:
          info.messageId ||
          null,

        accepted,
        rejected,
      };
    }

    const sentAt =
      new Date();

    await prisma.billingCharge.update({
      where: {
        id:
          charge.id,
      },

      data: {
        status:
          charge.status === "EMITIDA"
            ? "ENVIADA"
            : charge.status,

        sentToClientAt:
          charge.sentToClientAt ||
          sentAt,

        initialEmailSentAt:
          sentAt,

        initialEmailLastAttemptAt:
          sentAt,

        initialEmailAttemptCount: {
          increment:
            1,
        },

        initialEmailMessageId:
          info.messageId ||
          null,

        initialEmailAcceptedJson:
          safeJson(
            accepted
          ),

        initialEmailRejectedJson:
          safeJson(
            rejected
          ),

        initialEmailError:
          null,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId:
          null,

        userName:
          "SIS Amazonika",

        userEmail:
          null,

        userRole:
          "SYSTEM",

        action:
          "FINANCE_INITIAL_CHARGE_EMAIL_ACCEPTED",

        entity:
          "BillingCharge",

        entityId:
          String(
            charge.id
          ),

        description:
          `Servidor SMTP aceitou o envio inicial da cobrança do lançamento financeiro ${transaction.id}.`,

        metadata:
          JSON.stringify({
            transactionId:
              transaction.id,

            billingChargeId:
              charge.id,

            messageId:
              info.messageId,

            accepted,

            rejected,

            publicUrl,
          }),
      },
    });

    return {
      status:
        "ACCEPTED_BY_SMTP",

      reason:
        "Mensagem aceita pelo servidor SMTP. Entrega final e leitura não confirmadas.",

      messageId:
        info.messageId ||
        null,

      accepted,
      rejected,
    };
  } catch (error: any) {
    const message =
      String(
        error?.message ||
        "Erro desconhecido no envio inicial da cobrança."
      );

    await registerFailure(
      message
    ).catch(
      () => undefined
    );

    return {
      status:
        "ERROR",

      reason:
        message,
    };
  }
}




/*
 * ======================================================
 * RECIBO DE PAGAMENTO (Financeiro V2)
 * ======================================================
 *
 * Recibo completo e rastreável: logomarca, pagador, recebedor,
 * referência (serviço, proposta, protocolo, parcela), dados do Pix
 * (TXID e identificador E2E do Banco Central), valor por extenso,
 * QR Code para conferência pública e assinatura digital ICP-Brasil
 * com o e-CNPJ da empresa (quando configurado no servidor).
 */

function brlAmountInWords(cents: number): string {
  const units = ["", "um", "dois", "três", "quatro", "cinco", "seis", "sete", "oito", "nove"];
  const teens = ["dez", "onze", "doze", "treze", "quatorze", "quinze", "dezesseis", "dezessete", "dezoito", "dezenove"];
  const tens = ["", "", "vinte", "trinta", "quarenta", "cinquenta", "sessenta", "setenta", "oitenta", "noventa"];
  const hundreds = ["", "cento", "duzentos", "trezentos", "quatrocentos", "quinhentos", "seiscentos", "setecentos", "oitocentos", "novecentos"];

  const upTo999 = (n: number): string => {
    if (n === 0) return "";
    if (n === 100) return "cem";
    const parts: string[] = [];
    const h = Math.floor(n / 100);
    const rest = n % 100;
    if (h) parts.push(hundreds[h]);
    if (rest >= 10 && rest < 20) parts.push(teens[rest - 10]);
    else {
      const t = Math.floor(rest / 10);
      const u = rest % 10;
      if (t) parts.push(tens[t]);
      if (u) parts.push(units[u]);
    }
    return parts.join(" e ");
  };

  const integerWords = (n: number): string => {
    if (n === 0) return "zero";
    const groups: { value: number; singular: string; plural: string }[] = [
      { value: Math.floor(n / 1_000_000_000) % 1000, singular: "bilhão", plural: "bilhões" },
      { value: Math.floor(n / 1_000_000) % 1000, singular: "milhão", plural: "milhões" },
      { value: Math.floor(n / 1000) % 1000, singular: "mil", plural: "mil" },
      { value: n % 1000, singular: "", plural: "" },
    ];
    const pieces: string[] = [];
    groups.forEach((group) => {
      if (!group.value) return;
      if (group.singular === "mil") {
        pieces.push(group.value === 1 ? "mil" : `${upTo999(group.value)} mil`);
      } else if (group.singular) {
        pieces.push(`${upTo999(group.value)} ${group.value === 1 ? group.singular : group.plural}`);
      } else {
        pieces.push(upTo999(group.value));
      }
    });
    const last = n % 1000;
    if (pieces.length > 1 && last > 0 && (last < 100 || last % 100 === 0)) {
      const tail = pieces.pop();
      return `${pieces.join(" ")} e ${tail}`;
    }
    return pieces.join(" ");
  };

  const reais = Math.floor(cents / 100);
  const centavos = cents % 100;
  const parts: string[] = [];

  if (reais > 0) {
    const big = reais % 1_000_000 === 0 && reais >= 1_000_000;
    parts.push(`${integerWords(reais)}${big ? " de" : ""} ${reais === 1 ? "real" : "reais"}`);
  }
  if (centavos > 0) {
    parts.push(`${integerWords(centavos)} ${centavos === 1 ? "centavo" : "centavos"}`);
  }
  if (!parts.length) return "zero real";
  return parts.join(" e ");
}

function maskCpfCnpj(value?: string | null) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length === 11) return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
  if (digits.length === 14) {
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
  }
  return value ? String(value) : "-";
}

function formatCpfCnpj(value?: string | null) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length === 11) {
    return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`;
  }
  if (digits.length === 14) {
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
  }
  return value ? String(value) : "-";
}

function bbEndToEndIdFromRaw(raw?: string | null) {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    const pix = Array.isArray(data?.pix) ? data.pix[0] : null;
    return pix?.endToEndId ? String(pix.endToEndId) : null;
  } catch {
    return null;
  }
}

/** Código público de conferência do recibo (hash da cobrança). */
async function ensureBillingChargeVerificationHash(charge: any): Promise<string | null> {
  if (charge?.verificationHash) return String(charge.verificationHash);
  if (!charge?.id) return null;

  const fields = charge.publicToken
    ? {
        publicToken: charge.publicToken,
        verificationHash: generateBillingChargeVerificationHash(charge.publicToken),
      }
    : createBillingChargePublicFields();

  await prisma.billingCharge.update({
    where: { id: charge.id },
    data: fields,
  });

  charge.publicToken = fields.publicToken;
  charge.verificationHash = fields.verificationHash;
  return fields.verificationHash;
}

function receiptVerificationUrl(hash: string) {
  return `${getBillingPublicBaseUrl().replace(/\/$/, "")}/recibo/${hash}`;
}

function shortVerificationCode(hash: string) {
  return hash.slice(0, 16).toUpperCase().replace(/(.{4})(?!$)/g, "$1-");
}

/*
 * O recibo é o mesmo arquivo (REC-FIN-<id>.pdf) para o e-mail e para o
 * WhatsApp. Chamadas simultâneas do mesmo lançamento compartilham a
 * mesma geração, para um não ler o arquivo enquanto o outro escreve.
 */
const financeReceiptPdfInFlight = new Map<number, ReturnType<typeof generateFinanceReceiptPdf>>();

function generateFinanceReceiptPdfOnce(
  transactionInput: any,
  chargeInput: any,
  confirmationSource: "BANCO_DO_BRASIL" | "MANUAL"
) {
  const key = Number(transactionInput.id);
  const running = financeReceiptPdfInFlight.get(key);
  if (running) return running;

  const job = generateFinanceReceiptPdf(transactionInput, chargeInput, confirmationSource).finally(() => {
    financeReceiptPdfInFlight.delete(key);
  });
  financeReceiptPdfInFlight.set(key, job);
  return job;
}

async function generateFinanceReceiptPdf(
  transactionInput: any,
  chargeInput: any,
  confirmationSource: "BANCO_DO_BRASIL" | "MANUAL"
): Promise<{
  fileName: string;
  filePath: string;
  publicPath: string;
  signed?: boolean;
}> {
  const company = await getCompanySettings();

  // Releitura com todas as referências do lançamento.
  const transaction: any =
    (await prisma.financialTransaction.findUnique({
      where: { id: transactionInput.id },
      include: {
        client: true,
        protocol: true,
        catalogService: true,
        proposal: { select: { id: true, proposalNumber: true } },
        billingCharge: { include: { client: true } },
      },
    })) || transactionInput;

  const charge: any = transaction.billingCharge || chargeInput;
  const client = transaction.client || charge?.client || null;

  const amountCents = requireCanonicalCents(
    charge?.paidAmountCents ?? transaction.amountCents ?? charge?.amountCents,
    "Valor do recibo financeiro"
  );

  const paidAt = new Date(charge?.paidAt || transaction.paidAt || new Date());
  const issuedAt = new Date();
  const verificationHash = await ensureBillingChargeVerificationHash(charge);
  const verificationUrl = verificationHash ? receiptVerificationUrl(verificationHash) : null;
  const endToEndId = bbEndToEndIdFromRaw(charge?.rawResponse);
  const signer = pdfSignerInfo();

  const receiptNumber = `REC-FIN-${String(transaction.id).padStart(6, "0")}`;
  const outputDir = path.join(process.cwd(), "uploads", "documents");
  fs.mkdirSync(outputDir, { recursive: true });
  const fileName = `${receiptNumber}.pdf`;
  const filePath = path.join(outputDir, fileName);
  const publicPath = `/uploads/documents/${fileName}`;

  const tz = "America/Belem";
  const dateTime = (value: Date) =>
    new Intl.DateTimeFormat("pt-BR", {
      timeZone: tz,
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(value);
  const dateOnly = (value: Date) =>
    new Intl.DateTimeFormat("pt-BR", {
      timeZone: tz,
      day: "2-digit",
      month: "long",
      year: "numeric",
    }).format(value);

  const companyName =
    company.companyLegalName || company.companyName || "AMAZONIKA Engenharia & Meio Ambiente";
  const companyAddress = [
    company.companyAddress,
    company.companyCity && company.companyState
      ? `${company.companyCity}/${company.companyState}`
      : company.companyCity || company.companyState,
    company.companyZipCode ? `CEP ${company.companyZipCode}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const companyContact = [company.companyPhone || company.companyWhatsapp, company.companyEmail, company.companyWebsite]
    .filter(Boolean)
    .join(" · ");

  const green = "#123c32";
  const accent = "#2f8f5b";
  const muted = "#5b6b63";
  const line = "#dfe7e2";

  const doc = new PDFDocument({
    size: "A4",
    margins: { top: 40, bottom: 40, left: 48, right: 48 },
    info: {
      Title: `Recibo ${receiptNumber}`,
      Author: companyName,
      Subject: "Recibo de pagamento",
      Creator: "SIS Amazonika",
    },
  });

  const chunks: Buffer[] = [];
  doc.on("data", (chunk: Buffer) => chunks.push(chunk));
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const pageWidth = doc.page.width;
  const left = doc.page.margins.left;
  const right = pageWidth - doc.page.margins.right;
  const contentWidth = right - left;

  /* ---------- Cabeçalho ---------- */
  doc.rect(0, 0, pageWidth, 8).fill(green);

  const logoPath = [
    path.join(process.cwd(), "assets", "logo_header.png"),
    path.resolve(process.cwd(), "..", "backend", "assets", "logo_header.png"),
  ].find((candidate) => fs.existsSync(candidate));

  let brandX = left;
  if (logoPath) {
    try {
      doc.image(logoPath, left, 28, { fit: [58, 58] });
      brandX = left + 66;
    } catch {
      brandX = left;
    }
  }

  doc.font("Helvetica-Bold").fontSize(20).fillColor(green).text("AMAZONIKA", brandX, 36, {
    width: 220,
    characterSpacing: 0.5,
  });
  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor(accent)
    .text("ENGENHARIA & MEIO AMBIENTE", brandX, doc.y + 1, { width: 220, characterSpacing: 0.8 });

  const headerTextX = left + 290;
  doc
    .font("Helvetica-Bold")
    .fontSize(10)
    .fillColor(green)
    .text(companyName, headerTextX, 32, { width: right - headerTextX, align: "right" });
  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor(muted)
    .text(`CNPJ ${formatCpfCnpj(company.companyCnpj)}`, headerTextX, doc.y + 2, {
      width: right - headerTextX,
      align: "right",
    });
  if (companyAddress) {
    doc.text(companyAddress, headerTextX, doc.y + 1, { width: right - headerTextX, align: "right" });
  }
  if (companyContact) {
    doc.text(companyContact, headerTextX, doc.y + 1, { width: right - headerTextX, align: "right" });
  }

  let y = Math.max(doc.y, 92) + 14;
  doc.moveTo(left, y).lineTo(right, y).lineWidth(0.8).strokeColor(line).stroke();

  /* ---------- Título ---------- */
  y += 16;
  doc.font("Helvetica-Bold").fontSize(20).fillColor(green).text("RECIBO DE PAGAMENTO", left, y, {
    width: contentWidth * 0.6,
  });
  doc
    .font("Helvetica-Bold")
    .fontSize(10)
    .fillColor(green)
    .text(`Nº ${receiptNumber}`, left + contentWidth * 0.6, y + 2, {
      width: contentWidth * 0.4,
      align: "right",
    });
  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor(muted)
    .text(`Emitido em ${dateTime(issuedAt)}`, left + contentWidth * 0.6, doc.y + 2, {
      width: contentWidth * 0.4,
      align: "right",
    });

  /* ---------- Valor em destaque ---------- */
  y += 40;
  doc.roundedRect(left, y, contentWidth, 58, 10).fillAndStroke("#f1f8f4", "#cfe6d8");
  doc
    .font("Helvetica")
    .fontSize(9)
    .fillColor(muted)
    .text("VALOR RECEBIDO", left + 16, y + 10);
  doc
    .font("Helvetica-Bold")
    .fontSize(20)
    .fillColor(green)
    .text(formatCurrencyBRFromCents(amountCents, "Valor do recibo"), left + 16, y + 22);
  doc
    .font("Helvetica-Oblique")
    .fontSize(9)
    .fillColor(muted)
    .text(`(${brlAmountInWords(amountCents)})`, left + 200, y + 28, {
      width: contentWidth - 216,
      align: "right",
    });

  /* ---------- Declaração ---------- */
  y += 74;
  const description =
    transaction.description || charge?.description || `lançamento financeiro nº ${transaction.id}`;
  doc
    .font("Helvetica")
    .fontSize(10.5)
    .fillColor("#111827")
    .text(
      `Recebemos de ${client?.name || "-"}, inscrito(a) no CPF/CNPJ ${formatCpfCnpj(
        client?.cpfCnpj
      )}, a importância de ${formatCurrencyBRFromCents(amountCents, "Valor do recibo")} (${brlAmountInWords(
        amountCents
      )}), referente a ${description}, dando plena e geral quitação do valor recebido.`,
      left,
      y,
      { width: contentWidth, align: "justify", lineGap: 3 }
    );

  /* ---------- Quadros de dados ---------- */
  const section = (title: string, rows: [string, string | null | undefined][]) => {
    const visible = rows.filter(([, value]) => value != null && String(value).trim() !== "");
    let top = doc.y + 14;
    doc.font("Helvetica-Bold").fontSize(9).fillColor(accent).text(title.toUpperCase(), left, top, {
      characterSpacing: 0.6,
    });
    top = doc.y + 4;
    doc.moveTo(left, top).lineTo(right, top).lineWidth(0.6).strokeColor(line).stroke();
    top += 6;
    visible.forEach(([label, value]) => {
      doc.font("Helvetica").fontSize(9).fillColor(muted).text(label, left, top, { width: 150 });
      doc
        .font("Helvetica-Bold")
        .fontSize(9.5)
        .fillColor("#111827")
        .text(String(value), left + 155, top, { width: contentWidth - 155 });
      top = Math.max(doc.y, top + 12) + 4;
    });
    doc.y = top;
  };

  doc.y = doc.y + 2;

  section("Pagador", [
    ["Nome / Razão social", client?.name],
    ["CPF / CNPJ", formatCpfCnpj(client?.cpfCnpj)],
    ["E-mail", client?.email],
  ]);

  const installmentLabel =
    charge?.installmentNumber || transaction.installmentNumber
      ? `${charge?.installmentNumber || transaction.installmentNumber}${
          charge?.totalInstallments || transaction.totalInstallments
            ? ` de ${charge?.totalInstallments || transaction.totalInstallments}`
            : ""
        }`
      : transaction.type === "ENTRADA"
      ? "Entrada / pagamento único"
      : null;

  section("Referente a", [
    ["Descrição", description],
    ["Serviço", transaction.catalogService?.name],
    ["Proposta", transaction.proposal?.proposalNumber],
    ["Protocolo", transaction.protocol?.protocolNumber],
    ["Parcela", installmentLabel],
    ["Vencimento", transaction.dueDate ? formatDueDateBR(transaction.dueDate) : null],
    ["Lançamento", `#${transaction.id}`],
  ]);

  section("Pagamento", [
    [
      "Forma",
      confirmationSource === "BANCO_DO_BRASIL"
        ? "Pix — Banco do Brasil (confirmação automática)"
        : "Confirmação administrativa",
    ],
    ["Data e hora", `${dateTime(paidAt)} (horário de Brasília/Belém)`],
    ["TXID", charge?.txid],
    ["Identificador E2E (Bacen)", endToEndId],
    ["Recebedor", `${companyName} — CNPJ ${formatCpfCnpj(company.companyCnpj)}`],
  ]);

  /* ---------- Autenticação: QR Code + assinatura ---------- */
  let blockTop = doc.y + 18;
  const blockHeight = 118;
  if (blockTop + blockHeight + 40 > doc.page.height - doc.page.margins.bottom) {
    doc.addPage();
    blockTop = doc.page.margins.top;
  }

  doc.roundedRect(left, blockTop, contentWidth, blockHeight, 10).lineWidth(0.8).strokeColor(line).stroke();

  if (verificationUrl) {
    const qrBuffer = await QRCode.toBuffer(verificationUrl, {
      errorCorrectionLevel: "M",
      margin: 1,
      width: 300,
      color: { dark: green, light: "#ffffff" },
    });
    doc.image(qrBuffer, left + 12, blockTop + 10, { width: 98, height: 98 });
  }

  const textX = left + 124;
  const textWidth = contentWidth - 136;
  doc
    .font("Helvetica-Bold")
    .fontSize(10)
    .fillColor(green)
    .text("Autenticidade do documento", textX, blockTop + 12, { width: textWidth });
  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor("#374151")
    .text(
      verificationUrl
        ? "Leia o QR Code ou acesse o endereço abaixo para conferir este recibo na base do SIS Amazonika."
        : "Recibo emitido eletronicamente pelo SIS Amazonika.",
      textX,
      doc.y + 3,
      { width: textWidth }
    );
  if (verificationUrl && verificationHash) {
    doc
      .font("Helvetica-Bold")
      .fontSize(9)
      .fillColor("#111827")
      .text(`Código de verificação: ${shortVerificationCode(verificationHash)}`, textX, doc.y + 4, {
        width: textWidth,
      });
    doc
      .font("Helvetica")
      .fontSize(7)
      .fillColor(muted)
      .text(verificationUrl, textX, doc.y + 2, { width: textWidth, link: verificationUrl });
  }
  doc
    .font("Helvetica")
    .fontSize(8)
    .fillColor(signer ? accent : muted)
    .text(
      signer
        ? `Assinado digitalmente por ${signer.subjectName} com certificado ICP-Brasil (e-CNPJ). Valide em validar.iti.gov.br.`
        : "Documento sem assinatura digital.",
      textX,
      doc.y + 5,
      { width: textWidth }
    );

  /* ---------- Local, data e rodapé ---------- */
  doc
    .font("Helvetica")
    .fontSize(10)
    .fillColor("#111827")
    .text(
      `${company.companyCity || "Macapá"}/${company.companyState || "AP"}, ${dateOnly(issuedAt)}.`,
      left,
      blockTop + blockHeight + 16,
      { width: contentWidth, align: "right" }
    );

  const footerY = doc.page.height - doc.page.margins.bottom - 14;
  doc
    .font("Helvetica")
    .fontSize(7.5)
    .fillColor(muted)
    .text(
      company.companyFooterText ||
        "Recibo gerado eletronicamente pelo SIS Amazonika após a confirmação do pagamento.",
      left,
      footerY,
      { width: contentWidth, align: "center", lineBreak: false }
    );
  doc.rect(0, doc.page.height - 6, pageWidth, 6).fill(green);

  doc.end();
  const pdfBuffer = await finished;

  const signedResult = await signPdfBuffer(pdfBuffer, {
    reason: `Recibo de pagamento ${receiptNumber}`,
    location: `${company.companyCity || "Macapá"}/${company.companyState || "AP"}`,
    contactInfo: company.companyEmail || "",
  });

  fs.writeFileSync(filePath, signedResult.buffer);

  return {
    fileName,
    filePath,
    publicPath,
    signed: signedResult.signed,
  };
}

async function sendFinancePaymentConfirmationEmail(
  transactionId: number,
  confirmationSource: "BANCO_DO_BRASIL" | "MANUAL",
  options: { resend?: boolean; requestedBy?: AuthRequest["user"] } = {}
) {
  const transaction =
    await prisma.financialTransaction.findUnique({
      where: {
        id: transactionId,
      },
      include: {
        client: true,
        billingCharge: {
          include: {
            client: true,
          },
        },
      },
    });

  if (!transaction) {
    return {
      status: "SKIPPED",
      reason: "Lançamento financeiro não encontrado.",
    };
  }

  const charge =
    transaction.billingCharge;

  if (!charge) {
    return {
      status: "SKIPPED",
      reason: "Cobrança não vinculada ao lançamento financeiro.",
    };
  }

  // WhatsApp com o recibo em PDF. No "Reenviar recibo" sai de novo (chave própria).
  void notifyClientBillingWhatsApp(transaction.id, "PAYMENT_CONFIRMED", {
    confirmationSource,
    dedupeSuffix: options.resend ? `REENVIO-${Date.now()}` : undefined,
  });

  const settings =
    await getFinanceAutoChargeSettings();

  if (!settings.sendEmail && !options.resend) {
    return {
      status: "SKIPPED",
      reason: "Envio automático de e-mail está desativado.",
    };
  }

  if (
    transaction.emailNotificationEnabled === false &&
    !options.resend
  ) {
    return {
      status: "SKIPPED",
      reason: "E-mail está desativado para este lançamento.",
    };
  }

  const client =
    transaction.client ||
    charge.client ||
    null;

  if (!client?.email) {
    return {
      status: "SKIPPED",
      reason: "Cliente sem e-mail cadastrado.",
    };
  }

  const previousSuccess =
    await prisma.auditLog.findFirst({
      where: {
        action:
          "FINANCE_PAYMENT_CONFIRMATION_EMAIL_SENT",
        entity:
          "FinancialTransaction",
        entityId:
          String(transaction.id),
      },
      orderBy: {
        id: "desc",
      },
    });

  if (previousSuccess && !options.resend) {
    return {
      status: "SKIPPED",
      reason:
        "Aviso de pagamento já enviado anteriormente.",
    };
  }

  try {
    const transporter =
      await createTransporterFromSettings();

    if (!transporter) {
      throw new Error(
        "SMTP não configurado para envio do aviso de pagamento."
      );
    }

    const company =
      await getCompanySettings();

    const smtp =
      await getSmtpSettings();

    const publicUrl =
      getChargePublicUrl(charge);

    const amountCents =
      requireCanonicalCents(
        transaction.amountCents ??
          charge.amountCents,
        "Valor do pagamento confirmado"
      );

    const amount =
      formatCurrencyBRFromCents(
        amountCents
      );

    const paidAt =
      transaction.paidAt ||
      charge.paidAt ||
      new Date();

    const paidDate =
      new Intl.DateTimeFormat(
        "pt-BR",
        {
          timeZone:
            "America/Belem",
          dateStyle:
            "short",
          timeStyle:
            "short",
        }
      ).format(
        new Date(paidAt)
      );

    const sourceLabel =
      confirmationSource ===
      "BANCO_DO_BRASIL"
        ? "Banco do Brasil"
        : "Confirmação administrativa";

    const receiptPdf =
      await generateFinanceReceiptPdfOnce(
        transaction,
        charge,
        confirmationSource
      );

    const html =
      buildEmailLayout(
        `
          <p>
            Prezado(a)
            <strong>${escapeHtml(client.name)}</strong>,
          </p>

          <p>
            Confirmamos o recebimento do seu pagamento.
          </p>

          <div style="
            background:#f8fbf9;
            border:1px solid #dfe7e2;
            border-radius:16px;
            padding:18px;
            margin:18px 0;
          ">
            <p>
              <strong>Cobrança:</strong>
              ${escapeHtml(
                transaction.description ||
                charge.description ||
                `Cobrança #${charge.id}`
              )}
            </p>

            <p>
              <strong>Valor:</strong>
              ${escapeHtml(amount)}
            </p>

            <p>
              <strong>Data do pagamento:</strong>
              ${escapeHtml(paidDate)}
            </p>

            <p>
              <strong>Confirmação:</strong>
              ${escapeHtml(sourceLabel)}
            </p>

            ${
              charge.txid
                ? `
                  <p>
                    <strong>TXID:</strong>
                    ${escapeHtml(charge.txid)}
                  </p>
                `
                : ""
            }
          </div>

          <p>
            A situação financeira desta cobrança foi
            atualizada para <strong>PAGO</strong>.
          </p>

          <p style="text-align:center;margin:28px 0;">
            <a
              href="${escapeHtml(publicUrl)}"
              style="
                display:inline-block;
                background:#0f4f3a;
                color:#ffffff;
                text-decoration:none;
                padding:14px 24px;
                border-radius:999px;
                font-weight:bold;
              "
            >
              Ver cobrança
            </a>
          </p>
        `,
        {
          eyebrow:
            "Financeiro",
          title:
            "Pagamento confirmado",
          subtitle:
            company.companyName ||
            "Amazonika Engenharia",
        }
      );

    const info =
      await transporter.sendMail({
        from:
          smtp.smtpFrom,

        to:
          client.email,

        subject:
          `Pagamento confirmado - ${
            company.companyName ||
            "Amazonika Engenharia"
          }`,

        html,

        attachments: [
          ...getEmailImageAttachments(),
          {
            filename:
              receiptPdf.fileName,
            path:
              receiptPdf.filePath,
          },
        ],
      });

    const accepted =
      Array.isArray(info.accepted)
        ? info.accepted
        : [];

    const rejected =
      Array.isArray(info.rejected)
        ? info.rejected
        : [];

    if (accepted.length === 0) {
      throw new Error(
        "Servidor SMTP não aceitou o destinatário."
      );
    }

    const requester =
      options.requestedBy;

    await prisma.auditLog.create({
      data: {
        userId: requester?.id ?? null,
        userName:
          requester?.name || "SIS Amazonika",
        userEmail: requester?.email ?? null,
        userRole:
          requester?.role || "SYSTEM",
        action:
          options.resend
            ? "FINANCE_PAYMENT_RECEIPT_RESENT"
            : "FINANCE_PAYMENT_CONFIRMATION_EMAIL_SENT",
        entity:
          "FinancialTransaction",
        entityId:
          String(transaction.id),
        description:
          options.resend
            ? `Recibo de pagamento reenviado para ${client.email}.`
            : `Aviso de pagamento confirmado enviado para ${client.email}.`,
        metadata:
          JSON.stringify({
            transactionId:
              transaction.id,
            billingChargeId:
              charge.id,
            confirmationSource,
            messageId:
              info.messageId,
            receiptFileName:
              receiptPdf.fileName,
            receiptPath:
              receiptPdf.publicPath,
            accepted,
            rejected,
          }),
      },
    });

    return {
      status: "SENT",
      messageId:
        info.messageId,
    };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : String(error);

    console.error(
      "Pagamento confirmado, mas erro ao enviar aviso Financeiro V2:",
      {
        transactionId,
        confirmationSource,
        message,
      }
    );

    await prisma.auditLog.create({
      data: {
        userId: null,
        userName:
          "SIS Amazonika",
        userEmail: null,
        userRole:
          "SYSTEM",
        action:
          "FINANCE_PAYMENT_CONFIRMATION_EMAIL_ERROR",
        entity:
          "FinancialTransaction",
        entityId:
          String(transaction.id),
        description:
          "Pagamento confirmado, mas ocorreu erro no envio do aviso ao cliente.",
        metadata:
          JSON.stringify({
            transactionId:
              transaction.id,
            billingChargeId:
              charge.id,
            confirmationSource,
            error:
              message,
          }),
      },
    }).catch(
      () => undefined
    );

    return {
      status: "ERROR",
      reason:
        message,
    };
  }
}

/*
 * Modo de ensaio da automação financeira.
 * Com FINANCE_AUTOMATION_TEST_CLIENT_IDS=12,34 no .env, a emissão
 * automática de Pix e os avisos por e-mail só atendem esses clientes,
 * mesmo que outros lançamentos estejam marcados para cobrança automática.
 * Vazio ou ausente = todos os lançamentos marcados.
 */
function financeAutomationTestClientIds(): number[] | null {
  const raw = String(process.env.FINANCE_AUTOMATION_TEST_CLIENT_IDS || "").trim();
  if (!raw) return null;
  return raw
    .split(/[,;\s]+/)
    .map((v) => Number(v))
    .filter((v) => Number.isInteger(v) && v > 0);
}

function financeAutomationClientFilter() {
  const ids = financeAutomationTestClientIds();
  return ids ? { clientId: { in: ids } } : {};
}

function processFinanceAutoCharges(
  options?: Parameters<typeof processFinanceAutoChargesUnlocked>[0]
) {
  return runFinanceJobSerialized(() => processFinanceAutoChargesUnlocked(options));
}

async function processFinanceAutoChargesUnlocked(
  options?: {
    daysAhead?: number;
    transactionId?: number;
    dryRun?: boolean;

    /*
     * Ação manual explícita de GERENTE/PROGRAMADOR.
     * Ignora somente regras de agendamento automático.
     */
    manual?: boolean;
  }
) {
  const settings =
    await getFinanceAutoChargeSettings();

  const manual =
    options?.manual === true;

  if (
    manual &&
    (
      !Number.isInteger(options?.transactionId) ||
      Number(options?.transactionId) <= 0
    )
  ) {
    throw new Error(
      "O processamento manual exige uma transação financeira específica."
    );
  }

  const daysAhead =
    Math.max(
      0,
      Math.min(
        60,
        Number(
          options?.daysAhead ??
            settings.issueDaysBeforeDue ??
            7
        )
      )
    );

  const today =
    financeTodayDateOnly();

  if (
    !settings.enabled &&
    !options?.dryRun &&
    !manual
  ) {
    return {
      today,

      daysAhead,

      checked:
        0,

      eligible:
        0,

      created:
        0,

      recovered:
        0,

      skipped:
        0,

      errors:
        0,

      results: [
        {
          transactionId:
            0,

          status:
            "SKIPPED",

          reason:
            "Automação de cobranças está desativada nas configurações.",
        },
      ],
    };
  }

  const transactions =
    await prisma
      .financialTransaction
      .findMany({
        where: {
          ...(options?.transactionId
            ? {
                id:
                  options.transactionId,
              }
            : {}),

          type: {
            in: [
              "ENTRADA",
              "PARCELA",
            ],
          },

          status:
            "PENDENTE",

          ...(!manual
            ? {
                autoChargeEnabled:
                  true,
                ...financeAutomationClientFilter(),
              }
            : {}),

          dueDate: {
            not:
              null,
          },
        },

        include: {
          client:
            true,

          catalogService:
            true,

          billingCharge:
            true,

          protocol: {
            include: {
              client:
                true,

              serviceType:
                true,

              contracts: {
                where: {
                  status:
                    "ASSINADO",
                },

                orderBy: {
                  createdAt:
                    "desc",
                },

                take:
                  1,
              },
            },
          },
        },

        orderBy: {
          dueDate:
            "asc",
        },
      });

  const results:
    FinanceAutoChargeResult[] =
      [];

  let eligible = 0;
  let created = 0;
  let recovered = 0;
  let skipped = 0;
  let errors = 0;

  for (
    const transaction of transactions
  ) {
    try {
      /*
       * -----------------------------------------------
       * IDEMPOTÊNCIA
       * -----------------------------------------------
       */
      if (
        transaction.providerTxId
      ) {
        const initialEmail =
          await sendFinanceInitialChargeEmail(
            transaction.id
          );

        skipped += 1;

        results.push({
          transactionId:
            transaction.id,

          status:
            "SKIPPED",

          reason:
            "A transação já possui TXID Pix.",

          txid:
            transaction.providerTxId,

          initialEmailStatus:
            initialEmail.status,

          initialEmailReason:
            initialEmail.reason,
        });

        continue;
      }

      if (
        !transaction.dueDate
      ) {
        skipped += 1;

        results.push({
          transactionId:
            transaction.id,
          status:
            "SKIPPED",
          reason:
            "Lançamento sem vencimento.",
        });

        continue;
      }

      const dueDateOnly =
        financeDateOnly(
          transaction.dueDate
        );

      const daysUntilDue =
        financeDaysBetween(
          today,
          dueDateOnly
        );

      /*
       * Não abre cobrança antecipadamente demais.
       */
      if (
        !manual &&
        daysUntilDue >
          daysAhead
      ) {
        skipped += 1;

        results.push({
          transactionId:
            transaction.id,
          status:
            "SKIPPED",
          reason:
            `Ainda faltam ${daysUntilDue} dia(s) para o vencimento.`,
        });

        continue;
      }

      /*
       * Nunca emitimos uma NOVA CobV com vencimento passado.
       *
       * Automático:
       *   simplesmente ignora a obrigação vencida.
       *
       * Manual:
       *   também não envia vencimento retroativo ao Banco
       *   do Brasil. O usuário deve primeiro reprogramar
       *   o vencimento e depois processar a cobrança.
       *
       * A política futura de inadimplência/reemissão será
       * tratada separadamente.
       */
      if (
        daysUntilDue < 0
      ) {
        skipped += 1;

        results.push({
          transactionId:
            transaction.id,
          status:
            "SKIPPED",
          reason:
            manual
              ? "Obrigação vencida. Reprograme o vencimento antes de processar a cobrança."
              : "Parcela vencida. Cobrança automática não emitida retroativamente.",
        });

        continue;
      }

      eligible += 1;

      const client =
        transaction.client ||
        transaction.protocol
          ?.client ||
        null;

      if (!client) {
        errors += 1;

        results.push({
          transactionId:
            transaction.id,
          status:
            "ERROR",
          reason:
            "A transação não possui cliente vinculado.",
        });

        continue;
      }

      const shouldSendFinanceDebtor =
        String(
          process.env.BB_SEND_DEBTOR ||
            "false"
        ).toLowerCase() === "true";

      if (
        shouldSendFinanceDebtor &&
        !isValidFinancePixDocument(
          client.cpfCnpj
        )
      ) {
        errors += 1;

        results.push({
          transactionId:
            transaction.id,
          status:
            "ERROR",
          reason:
            "Cliente sem CPF/CNPJ válido para envio do devedor ao Pix.",
        });

        continue;
      }

      let transactionAmountCents: number;

      try {
        transactionAmountCents = requirePositiveOperationalCents({
          canonicalCents: transaction.amountCents,
          legacyReais: transaction.amount,
          legacyClassification: "AMBIGUOUS",
          label: "Valor da transação financeira",
        });
      } catch (moneyError) {
        errors += 1;

        results.push({
          transactionId:
            transaction.id,
          status:
            "ERROR",
          reason: moneyError instanceof Error
            ? moneyError.message
            : "Valor financeiro inválido.",
        });

        continue;
      }

      const txid =
        generateFinanceBbPixTxid(
            transaction.id,
            transaction.billingCharge?.pixRevision ?? 0
          );

      /*
       * Financeiro V2:
       * protocolo é opcional para lançamento direto.
       */
      const contract =
        transaction.protocol
          ?.contracts?.[0] ||
        null;

      const chargeType =
        transaction.type === "PARCELA"
          ? "PARCELA"
          : "ENTRADA";

      const billingInstallmentNumber =
        chargeType === "PARCELA"
          ? transaction.installmentNumber || 1
          : null;

      /*
       * DRY RUN:
       * nenhuma BillingCharge é criada e nenhuma chamada
       * é enviada ao Banco do Brasil.
       */
      if (options?.dryRun) {
        results.push({
          transactionId:
            transaction.id,

          status:
            "DRY_RUN",

          reason:
            transaction.billingCharge
              ? `Transação elegível. BillingCharge #${transaction.billingCharge.id} já vinculada. Nenhuma chamada ao Banco do Brasil foi realizada.`
              : "Transação elegível. BillingCharge será criada quando o processamento real for autorizado. Nenhuma chamada ao Banco do Brasil foi realizada.",

          txid,
        });

        continue;
      }

      /*
       * ------------------------------------------------
       * BillingCharge é a camada operacional oficial.
       * ------------------------------------------------
       *
       * financialTransactionId possui UNIQUE no banco,
       * impedindo duas BillingCharge para a mesma parcela.
       */
      const billingChargeAlreadyExisted =
        Boolean(
          transaction.billingCharge
        );

      let billingCharge =
        transaction.billingCharge;

      if (!billingCharge) {
        billingCharge =
          await prisma.billingCharge.create({
            data: {
              protocolId:
                transaction.protocolId ||
                null,

              clientId:
                client.id,

              contractId:
                contract?.id ||
                null,

              createdById:
                transaction.createdById ||
                null,

              financialTransactionId:
                transaction.id,

              ...createBillingChargePublicFields(),

              provider:
                "BANCO_DO_BRASIL",

              /*
               * Política fiscal definida nas configurações
               * de cobranças automáticas.
               */
              fiscalMode:
                settings.defaultFiscalMode ||
                "RECIBO_POSTERIOR",

              status:
                "PRONTA_PARA_EMISSAO",

              chargeType,

              description:
                transaction.description ||
                `Cobrança financeira ${transaction.id}`,

              /*
               * Campo legado mantido apenas para
               * compatibilidade de telas/rotas antigas.
               */
              amount:
                legacyReaisFromCents(
                  transactionAmountCents,
                  "integer-reais"
                ),

              /*
               * Valor bancário canônico em centavos.
               */
              amountCents:
                transactionAmountCents,

              dueDate:
                transaction.dueDate,

              installmentNumber:
                billingInstallmentNumber,
              totalInstallments:
                chargeType === "PARCELA"
                  ? transaction.totalInstallments
                  : null,

              txid,

              notes:
                `Cobrança criada automaticamente pelo Financeiro V2 a partir do lançamento ${transaction.id}.`,
            },
          });

        await prisma.auditLog.create({
          data: {
            userId:
              null,

            userName:
              "SIS Amazonika",

            userEmail:
              null,

            userRole:
              "SYSTEM",

            action:
              "FINANCE_BILLING_CHARGE_CREATED",

            entity:
              "BillingCharge",

            entityId:
              String(
                billingCharge.id
              ),

            description:
              `BillingCharge criada para o lançamento financeiro ${transaction.id}.`,

            metadata:
              JSON.stringify({
                transactionId:
                  transaction.id,

                billingChargeId:
                  billingCharge.id,

                protocolId:
                  transaction.protocolId,

                contractId:
                  contract?.id ||
                  null,

                amountCents:
                  transactionAmountCents,

                dueDate:
                  dueDateOnly,

                txid,
              }),
          },
        });
      }

      /*
       * Se a BillingCharge já tiver sido emitida,
       * não emitimos novamente.
       */
      if (
        billingCharge.status === "EMITIDA" ||
        billingCharge.status === "ENVIADA" ||
        billingCharge.status === "PAGA"
      ) {
        await prisma.financialTransaction.update({
          where: {
            id:
              transaction.id,
          },

          data: {
            paymentProvider:
              "BANCO_DO_BRASIL",

            providerTxId:
              billingCharge.txid ||
              txid,

            chargeStatus:
              billingCharge.status,
          },
        });

        const initialEmail =
          await sendFinanceInitialChargeEmail(
            transaction.id
          );

        skipped += 1;

        results.push({
          transactionId:
            transaction.id,

          status:
            "SKIPPED",

          reason:
            `BillingCharge #${billingCharge.id} já está ${billingCharge.status}.`,

          txid:
            billingCharge.txid ||
            txid,

          initialEmailStatus:
            initialEmail.status,

          initialEmailReason:
            initialEmail.reason,
        });

        continue;
      }

      /*
         * Idempotência por ciclo de cobrança:
         *
         * - cobrança normal existente:
         *   reutiliza o TXID já persistido;
         *
         * - cobrança CANCELADA:
         *   inicia uma nova revisão e utiliza o TXID calculado
         *   a partir de transaction.id + pixRevision.
         */
        const isCancelledChargeReissue =
          billingChargeAlreadyExisted &&
          billingCharge.status === "CANCELADA";

        const effectiveTxid =
          isCancelledChargeReissue
            ? txid
            : billingCharge.txid || txid;

        let bbResult: any = null;
        let recoveredFromBb = false;

      /*
       * ------------------------------------------------
       * RECUPERAÇÃO IDEMPOTENTE
       * ------------------------------------------------
       *
       * Cenário protegido:
       *
       * 1. BillingCharge foi criada localmente;
       * 2. BB recebeu e criou a cobrança;
       * 3. aplicação caiu antes de persistir a resposta;
       * 4. worker é executado novamente.
       *
       * Nesse caso consultamos primeiro o mesmo TXID.
       * Só emitimos uma nova PUT quando o BB responde 404.
       */
      if (billingChargeAlreadyExisted) {
        try {
          bbResult =
            await getBbPixDueCharge(
              effectiveTxid
            );

          recoveredFromBb =
            true;
        } catch (lookupError: any) {
          const lookupStatus =
            Number(
              lookupError?.response?.status ||
              0
            );

          if (lookupStatus !== 404) {
            throw lookupError;
          }
        }
      }

      if (!bbResult) {
        bbResult =
          await createBbPixDueCharge({
            txid:
              effectiveTxid,

            amountInCents:
              transactionAmountCents,

            dueDate:
              transaction.dueDate,

            debtorName:
              client.name,

            debtorCpfCnpj:
              client.cpfCnpj,

            description:
              transaction.description ||
              `Cobrança financeira ${transaction.id}`,
          });
      }

      const providerChargeId =
        extractBbChargeId(
          bbResult
        );

      const bbStatus =
        String(
          bbResult?.status ||
          "ATIVA"
        ).toUpperCase();

      const pixCopiaECola =
        extractBbPixCopiaECola(
          bbResult
        );

      const pixLocation =
        extractBbChargeLocation(
          bbResult
        );

      billingCharge =
        await prisma.billingCharge.update({
          where: {
            id:
              billingCharge.id,
          },

          data: {
            provider:
              "BANCO_DO_BRASIL",

            status:
              "EMITIDA",

            externalId:
              bbResult?.txid ||
              effectiveTxid,

            txid:
              bbResult?.txid ||
              effectiveTxid,

            pixKey:
              bbResult?.chave ||
              process.env.BB_PIX_KEY ||
              null,

            pixCopyPaste:
              pixCopiaECola,

            pixQrCode:
              pixLocation,

            rawRequest:
              safeJson({
                source:
                  "FINANCEIRO_V2",

                transactionId:
                  transaction.id,

                billingChargeId:
                  billingCharge.id,

                txid:
                  effectiveTxid,

                amountCents:
                  transactionAmountCents,

                dueDate:
                  dueDateOnly,
              }),

            rawResponse:
              safeJson(
                bbResult
              ),

            errorMessage:
              null,

            /*
             * Reemissão Pix:
             * inicia novo ciclo de comunicação somente quando
             * a cobrança anterior estava CANCELADA.
             *
             * A evidência histórica do ciclo anterior permanece
             * preservada no AuditLog.
             */
            ...(isCancelledChargeReissue
              ? {
                  initialEmailSentAt:
                    null,

                  initialEmailLastAttemptAt:
                    null,

                  initialEmailAttemptCount:
                    0,

                  initialEmailMessageId:
                    null,

                  initialEmailAcceptedJson:
                    null,

                  initialEmailRejectedJson:
                    null,

                  initialEmailError:
                    null,

                  sentToClientAt:
                    null,

                  paymentConfirmationEmailSentAt:
                    null,
                }
              : {}),
          },
        });

      await prisma.financialTransaction.update({
        where: {
          id:
            transaction.id,
        },

        data: {
          paymentProvider:
            "BANCO_DO_BRASIL",

          providerChargeId,

          providerTxId:
            billingCharge.txid ||
            effectiveTxid,

          chargeStatus:
            bbStatus,

          chargeCreatedAt:
            new Date(),

          chargeExpiresAt:
            financeAddDays(
              transaction.dueDate,
              30
            ),
        },
      });

      await prisma.auditLog.create({
        data: {
          userId:
            null,

          userName:
            "SIS Amazonika",

          userEmail:
            null,

          userRole:
            "SYSTEM",

          action:
            isCancelledChargeReissue
              ? "FINANCE_AUTO_BB_PIX_REISSUED"
              : recoveredFromBb
                ? "FINANCE_AUTO_BB_PIX_RECOVERED"
                : "FINANCE_AUTO_BB_PIX_CREATED",

          entity:
            "BillingCharge",

          entityId:
            String(
              billingCharge.id
            ),

          description:
            isCancelledChargeReissue
              ? `Cobrança Pix BB reemitida para o lançamento financeiro ${transaction.id}, revisão ${billingCharge.pixRevision}.`
              : recoveredFromBb
                ? `Cobrança Pix BB recuperada pelo TXID para o lançamento financeiro ${transaction.id}.`
                : `Cobrança Pix BB criada automaticamente para o lançamento financeiro ${transaction.id}.`,

          metadata:
            JSON.stringify({
              transactionId:
                transaction.id,

              billingChargeId:
                billingCharge.id,

              installmentGroupId:
                transaction.installmentGroupId,

              installmentNumber:
                transaction.installmentNumber,

              totalInstallments:
                transaction.totalInstallments,

              amountInCents:
                transactionAmountCents,

              dueDate:
                dueDateOnly,

              txid:
                billingCharge.txid ||
                effectiveTxid,

              providerChargeId,

              bbStatus,

              provider:
                "BANCO_DO_BRASIL",
            }),
        },
      });

      if (recoveredFromBb) {
        recovered += 1;
      } else {
        created += 1;
      }

      /*
       * O Pix já foi criado/recuperado com sucesso.
       *
       * A partir daqui o e-mail é independente:
       * uma falha SMTP não pode transformar uma
       * cobrança bancária válida em erro bancário.
       */
      const initialEmail =
        await sendFinanceInitialChargeEmail(
          transaction.id
        );

      results.push({
        transactionId:
          transaction.id,

        status:
          recoveredFromBb
            ? "RECOVERED"
            : "CREATED",

        reason:
          recoveredFromBb
            ? "Cobrança já existente no Banco do Brasil foi recuperada pelo TXID sem nova emissão."
            : undefined,

        txid:
          billingCharge.txid ||
          effectiveTxid,

        initialEmailStatus:
          initialEmail.status,

        initialEmailReason:
          initialEmail.reason,
      });
    } catch (error: any) {
      errors += 1;

      console.error(
        "Erro ao processar cobrança automática financeira:",
        {
          transactionId:
            transaction.id,

          message:
            error?.message,

          status:
            error?.response
              ?.status,

          data:
            error?.response
              ?.data,
        }
      );

      /*
       * Registramos o erro no lançamento, mas NÃO gravamos
       * providerTxId. Dessa forma é permitido tentar novamente
       * depois que o problema for corrigido.
       */
      await prisma
        .financialTransaction
        .update({
          where: {
            id:
              transaction.id,
          },

          data: {
            paymentProvider:
              "BANCO_DO_BRASIL",

            chargeStatus:
              "ERROR",
          },
        })
        .catch(() => undefined);

      results.push({
        transactionId:
          transaction.id,

        status:
          "ERROR",

        reason:
          error?.response
            ?.data?.detail ||
          error?.response
            ?.data?.message ||
          error?.message ||
          "Erro desconhecido ao criar cobrança.",
      });
    }
  }

  return {
    daysAhead,
    today,

    checked:
      transactions.length,

    eligible,
    created,
    recovered,
    skipped,
    errors,

    results,
  };
}

app.get(
  "/finance/auto-charge-settings",
  authMiddleware,
  requireRoles([
    "GERENTE",
    "PROGRAMADOR",
  ]),
  async (_req: any, res) => {
    try {
      const settings =
        await getFinanceAutoChargeSettings();

      return res.json(settings);
    } catch (error: any) {
      console.error(
        "Erro ao carregar configurações de cobranças automáticas:",
        error
      );

      return res.status(500).json({
        message:
          error?.message ||
          "Erro ao carregar configurações de cobranças automáticas.",
      });
    }
  }
);

app.get(
  "/finance/auto-charge-scheduler-status",
  authMiddleware,
  requireRoles([
    "GERENTE",
    "PROGRAMADOR",
  ]),
  async (_req: any, res) => {
    try {
      const settings =
        await getFinanceAutoChargeSettings();

      const timeZone =
        normalizeFinanceSchedulerTimeZone(
          settings.schedulerTimeZone,
          "America/Belem"
        );

      const local =
        financeSchedulerLocalParts(
          new Date(),
          timeZone
        );

      const recentCharges =
        await prisma.billingCharge.findMany({
          where: {
            provider:
              "BANCO_DO_BRASIL",

            status: {
              in: [
                "EMITIDA",
                "ENVIADA",
                "PAGA",
                "VENCIDA",
              ],
            },
          },

          select: {
            id:
              true,

            financialTransactionId:
              true,

            description:
              true,

            status:
              true,

            dueDate:
              true,

            createdAt:
              true,

            initialEmailSentAt:
              true,

            initialEmailLastAttemptAt:
              true,

            initialEmailAttemptCount:
              true,

            initialEmailMessageId:
              true,

            initialEmailAcceptedJson:
              true,

            initialEmailRejectedJson:
              true,

            initialEmailError:
              true,

            client: {
              select: {
                name:
                  true,

                email:
                  true,
              },
            },

            financialTransaction: {
              select: {
                emailNotificationEnabled:
                  true,
              },
            },
          },

          orderBy: {
            updatedAt:
              "desc",
          },

          take:
            25,
        });

      const emailSummary = {
        acceptedBySmtp:
          0,

        failed:
          0,

        pending:
          0,

        disabled:
          0,
      };

      const emailRows =
        recentCharges.map(
          (charge) => {
            let emailStatus:
              | "ACCEPTED_BY_SMTP"
              | "ERROR"
              | "PENDING"
              | "DISABLED";

            if (
              !settings.sendEmail ||
              charge.financialTransaction
                ?.emailNotificationEnabled ===
              false
            ) {
              emailStatus =
                "DISABLED";

              emailSummary.disabled +=
                1;
            } else if (
              charge.initialEmailSentAt
            ) {
              emailStatus =
                "ACCEPTED_BY_SMTP";

              emailSummary.acceptedBySmtp +=
                1;
            } else if (
              charge.initialEmailLastAttemptAt &&
              charge.initialEmailError
            ) {
              emailStatus =
                "ERROR";

              emailSummary.failed +=
                1;
            } else {
              emailStatus =
                "PENDING";

              emailSummary.pending +=
                1;
            }

            return {
              billingChargeId:
                charge.id,

              financialTransactionId:
                charge.financialTransactionId,

              description:
                charge.description,

              chargeStatus:
                charge.status,

              dueDate:
                charge.dueDate,

              createdAt:
                charge.createdAt,

              clientName:
                charge.client?.name ||
                null,

              clientEmail:
                charge.client?.email ||
                null,

              emailStatus,

              attemptCount:
                charge.initialEmailAttemptCount,

              lastAttemptAt:
                charge.initialEmailLastAttemptAt,

              acceptedAt:
                charge.initialEmailSentAt,

              messageId:
                charge.initialEmailMessageId,

              accepted:
                charge.initialEmailAcceptedJson,

              rejected:
                charge.initialEmailRejectedJson,

              error:
                charge.initialEmailError,
            };
          }
        );

      return res.json({
        automation: {
          enabled:
            settings.enabled,

          bbEnvironment:
            String(
              process.env.BB_ENV ||
              "sandbox"
            ).toLowerCase(),

          timeZone,

          serverLocalDate:
            local.dateKey,

          serverLocalTime:
            `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`,
        },

        chargeSchedule: {
          hour:
            settings.chargeRunHour,

          minute:
            settings.chargeRunMinute,

          lastStartedAt:
            settings.lastChargeRunStartedAt,

          lastCompletedAt:
            settings.lastChargeRunCompletedAt,

          lastStatus:
            settings.lastChargeRunStatus,

          lastSummary:
            settings.lastChargeRunSummary,
        },

        noticeSchedule: {
          hour:
            settings.noticeRunHour,

          minute:
            settings.noticeRunMinute,

          lastStartedAt:
            settings.lastNoticeRunStartedAt,

          lastCompletedAt:
            settings.lastNoticeRunCompletedAt,

          lastStatus:
            settings.lastNoticeRunStatus,

          lastSummary:
            settings.lastNoticeRunSummary,
        },

        emailDelivery: {
          terminology:
            "ACCEPTED_BY_SMTP significa que o servidor SMTP aceitou a mensagem. Não confirma entrega final, leitura ou visualização pelo destinatário.",

          summary:
            emailSummary,

          recent:
            emailRows,
        },
      });
    } catch (error: any) {
      console.error(
        "Erro ao consultar monitoramento do scheduler financeiro:",
        error
      );

      return res.status(500).json({
        message:
          error?.message ||
          "Erro ao consultar monitoramento do scheduler financeiro.",
      });
    }
  }
);


app.put(
  "/finance/auto-charge-settings",
  authMiddleware,
  requireRoles([
    "GERENTE",
    "PROGRAMADOR",
  ]),
  async (req: any, res) => {
    try {
      const current =
        await getFinanceAutoChargeSettings();

      const body =
        (req.body || {}) as FinanceAutoChargeSettingsPayload;

      const defaultFiscalMode =
        body.defaultFiscalMode === "NOTA_FISCAL_ANTES" ||
        body.defaultFiscalMode === "RECIBO_POSTERIOR"
          ? body.defaultFiscalMode
          : current.defaultFiscalMode;

      const updated =
        await prisma.financeAutoChargeSettings.update({
          where: {
            id: 1,
          },

          data: {
            enabled:
              typeof body.enabled === "boolean"
                ? body.enabled
                : current.enabled,

            issueDaysBeforeDue:
              clampAutoChargeInteger(
                body.issueDaysBeforeDue,
                current.issueDaysBeforeDue,
                0,
                60
              ),

            firstNoticeDaysBeforeDue:
              clampAutoChargeInteger(
                body.firstNoticeDaysBeforeDue,
                current.firstNoticeDaysBeforeDue,
                0,
                60
              ),

            secondNoticeDaysBeforeDue:
              clampAutoChargeInteger(
                body.secondNoticeDaysBeforeDue,
                current.secondNoticeDaysBeforeDue,
                0,
                60
              ),

            sendDueDateNotice:
              typeof body.sendDueDateNotice === "boolean"
                ? body.sendDueDateNotice
                : current.sendDueDateNotice,

            overdueNoticeDaysAfterDue:
              clampAutoChargeInteger(
                body.overdueNoticeDaysAfterDue,
                current.overdueNoticeDaysAfterDue,
                0,
                60
              ),

            overdueNoticeRepeatEveryDays:
              clampAutoChargeInteger(
                body.overdueNoticeRepeatEveryDays,
                current.overdueNoticeRepeatEveryDays,
                1,
                30
              ),

            overdueNoticeMaxCount:
              clampAutoChargeInteger(
                body.overdueNoticeMaxCount,
                current.overdueNoticeMaxCount,
                0,
                20
              ),

            sendEmail:
              typeof body.sendEmail === "boolean"
                ? body.sendEmail
                : current.sendEmail,

            sendWhatsapp:
              typeof body.sendWhatsapp === "boolean"
                ? body.sendWhatsapp
                : current.sendWhatsapp,

            defaultFiscalMode,

            schedulerTimeZone:
              normalizeFinanceSchedulerTimeZone(
                body.schedulerTimeZone,
                current.schedulerTimeZone
              ),

            chargeRunHour:
              clampAutoChargeInteger(
                body.chargeRunHour,
                current.chargeRunHour,
                0,
                23
              ),

            chargeRunMinute:
              clampAutoChargeInteger(
                body.chargeRunMinute,
                current.chargeRunMinute,
                0,
                59
              ),

            noticeRunHour:
              clampAutoChargeInteger(
                body.noticeRunHour,
                current.noticeRunHour,
                0,
                23
              ),

            noticeRunMinute:
              clampAutoChargeInteger(
                body.noticeRunMinute,
                current.noticeRunMinute,
                0,
                59
              ),

            updatedById:
              req.user?.id ||
              null,
          },
        });

      await prisma.auditLog.create({
        data: {
          userId:
            req.user?.id ||
            null,

          userName:
            req.user?.name ||
            null,

          userEmail:
            req.user?.email ||
            null,

          userRole:
            req.user?.role ||
            null,

          action:
            "UPDATE_FINANCE_AUTO_CHARGE_SETTINGS",

          entity:
            "FinanceAutoChargeSettings",

          entityId:
            "1",

          description:
            "Configurações de cobranças automáticas atualizadas.",

          ipAddress:
            req.ip,

          metadata:
            JSON.stringify(updated),
        },
      });

      return res.json(updated);
    } catch (error: any) {
      console.error(
        "Erro ao atualizar configurações de cobranças automáticas:",
        error
      );

      return res.status(500).json({
        message:
          error?.message ||
          "Erro ao atualizar configurações de cobranças automáticas.",
      });
    }
  }
);


type FinanceAutoChargeNoticeResult = {
  transactionId: number;
  billingChargeId?: number | null;
  status:
    | "SENT"
    | "SKIPPED"
    | "ERROR";
  reason?: string;
  noticeType?: string;
  email?: string | null;
  publicUrl?: string | null;
};

function startOfDayLocal(date: Date) {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate()
  );
}

function dateDiffInDays(from: Date, to: Date) {
  const fromDay =
    startOfDayLocal(from).getTime();

  const toDay =
    startOfDayLocal(to).getTime();

  return Math.round(
    (toDay - fromDay) /
      (24 * 60 * 60 * 1000)
  );
}

function isSameLocalDate(
  first?: Date | null,
  second?: Date | null
) {
  if (!first || !second) {
    return false;
  }

  return (
    first.getFullYear() === second.getFullYear() &&
    first.getMonth() === second.getMonth() &&
    first.getDate() === second.getDate()
  );
}

function startOfLocalDay(value: Date) {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate());
}

/**
 * A cobrança nova (e-mail/WhatsApp "Nova cobrança") saiu hoje:
 * não manda também um lembrete no mesmo dia, senão o cliente
 * recebe a mesma cobrança duas vezes.
 */
function financeChargeFirstSentToday(
  charge: { createdAt?: Date | null; initialEmailSentAt?: Date | null } | null | undefined,
  today: Date
) {
  if (!charge) return false;
  return (
    isSameLocalDate(charge.initialEmailSentAt, today) ||
    isSameLocalDate(charge.createdAt, today)
  );
}

function resolveFinanceNoticeType(params: {
  today: Date;
  dueDate: Date;
  lastNotificationAt?: Date | null;
  notificationCount: number;
  settings: Awaited<ReturnType<typeof getFinanceAutoChargeSettings>>;
}) {
  const {
    today,
    dueDate,
    lastNotificationAt,
    notificationCount,
    settings,
  } = params;

  if (isSameLocalDate(lastNotificationAt, today)) {
    return null;
  }

  const daysUntilDue =
    dateDiffInDays(today, dueDate);

  if (
    daysUntilDue ===
    settings.firstNoticeDaysBeforeDue
  ) {
    return "PRIMEIRO_AVISO_ANTES_DO_VENCIMENTO";
  }

  if (
    daysUntilDue ===
    settings.secondNoticeDaysBeforeDue
  ) {
    return "SEGUNDO_AVISO_ANTES_DO_VENCIMENTO";
  }

  if (
    daysUntilDue === 0 &&
    settings.sendDueDateNotice
  ) {
    return "AVISO_NO_DIA_DO_VENCIMENTO";
  }

  if (daysUntilDue < 0) {
    const daysOverdue =
      Math.abs(daysUntilDue);

    if (
      daysOverdue <
      settings.overdueNoticeDaysAfterDue
    ) {
      return null;
    }

    if (
      notificationCount >=
      settings.overdueNoticeMaxCount
    ) {
      return null;
    }

    if (!lastNotificationAt) {
      return "AVISO_APOS_VENCIMENTO";
    }

    const daysSinceLastNotice =
      Math.abs(
        dateDiffInDays(
          lastNotificationAt,
          today
        )
      );

    if (
      daysSinceLastNotice >=
      settings.overdueNoticeRepeatEveryDays
    ) {
      return "REPETICAO_AVISO_ATRASO";
    }
  }

  return null;
}

function getFinanceNoticeSubject(params: {
  noticeType: string;
  chargeType?: string | null;
  dueDate: Date;
}) {
  const stage =
    params.chargeType === "PARCELA"
      ? "parcela"
      : "entrada";

  if (
    params.noticeType ===
    "AVISO_NO_DIA_DO_VENCIMENTO"
  ) {
    return `Sua cobrança da ${stage} vence hoje`;
  }

  if (
    params.noticeType ===
      "AVISO_APOS_VENCIMENTO" ||
    params.noticeType ===
      "REPETICAO_AVISO_ATRASO"
  ) {
    return `Cobrança da ${stage} em atraso`;
  }

  return `Lembrete de vencimento da ${stage}`;
}

function getFinanceNoticeIntro(params: {
  noticeType: string;
  clientName: string;
  chargeDescription: string;
  dueDate: Date;
}) {
  const dueDateText =
    formatDueDateBR(params.dueDate);

  if (
    params.noticeType ===
    "AVISO_NO_DIA_DO_VENCIMENTO"
  ) {
    return `Informamos que a cobrança "${escapeHtml(
      params.chargeDescription
    )}" vence hoje, ${dueDateText}.`;
  }

  if (
    params.noticeType ===
      "AVISO_APOS_VENCIMENTO" ||
    params.noticeType ===
      "REPETICAO_AVISO_ATRASO"
  ) {
    return `Identificamos que a cobrança "${escapeHtml(
      params.chargeDescription
    )}" venceu em ${dueDateText} e ainda consta como pendente.`;
  }

  return `Este é um lembrete de vencimento referente à cobrança "${escapeHtml(
    params.chargeDescription
  )}", com vencimento previsto para ${dueDateText}.`;
}

function processFinanceAutoChargeEmailNotices() {
  return runFinanceJobSerialized(() => processFinanceAutoChargeEmailNoticesUnlocked());
}

async function processFinanceAutoChargeEmailNoticesUnlocked() {
  const settings =
    await getFinanceAutoChargeSettings();

  // WhatsApp primeiro: os avisos por e-mail atualizam lastNotificationAt.
  let whatsapp: any = null;

  try {
    whatsapp = await processFinanceClientWhatsAppNotices();
  } catch (error: any) {
    whatsapp = { executed: false, error: error?.message || String(error) };
  }

  const today =
    new Date();

  const results:
    FinanceAutoChargeNoticeResult[] = [];

  if (!settings.enabled) {
    return {
      today:
        formatDateOnly(today),
      checked:
        0,
      sent:
        0,
      skipped:
        0,
      errors:
        0,
      results: [
        {
          transactionId:
            0,
          status:
            "SKIPPED",
          reason:
            "Automação de cobranças está desativada nas configurações.",
        },
      ],
    };
  }

  if (!settings.sendEmail) {
    return {
      today:
        formatDateOnly(today),
      checked:
        0,
      sent:
        0,
      skipped:
        0,
      errors:
        0,
      results: [
        {
          transactionId:
            0,
          status:
            "SKIPPED",
          reason:
            "Envio de avisos por e-mail está desativado nas configurações.",
        },
      ],
    };
  }

  const transporter =
    await createTransporterFromSettings();

  if (!transporter) {
    return {
      today:
        formatDateOnly(today),
      checked:
        0,
      sent:
        0,
      skipped:
        0,
      errors:
        1,
      results: [
        {
          transactionId:
            0,
          status:
            "ERROR",
          reason:
            "SMTP não configurado para envio de avisos automáticos.",
        },
      ],
    };
  }

  const company =
    await getCompanySettings();

  const smtpRows =
    await prisma.systemSetting.findMany({
      where: {
        group:
          "SMTP",
      },
    });

  const smtpSettings =
    Object.fromEntries(
      smtpRows.map((item) => [
        item.key,
        item.value || "",
      ])
    ) as Record<string, string>;

  const smtpFrom =
    smtpSettings.SMTP_FROM ||
    smtpSettings.SMTP_USER ||
    company.companyEmail ||
    undefined;

  const transactions =
    await prisma.financialTransaction.findMany({
      where: {
        type: {
          in: [
            "ENTRADA",
            "PARCELA",
          ],
        },
        status:
          "PENDENTE",
        autoChargeEnabled:
          true,
        ...financeAutomationClientFilter(),
        dueDate: {
          not:
            null,
        },
        billingCharge: {
          is: {
            status: {
              in: [
                "EMITIDA",
                "ENVIADA",
                "VENCIDA",
              ],
            },
            txid: {
              not:
                null,
            },
          },
        },
      },
      include: {
        client:
          true,
        billingCharge: {
          include: {
            client:
              true,
            protocol: {
              include: {
                serviceType:
                  true,
              },
            },
            contract:
              true,
          },
        },
      },
      orderBy: {
        dueDate:
          "asc",
      },
    });

  let sent =
    0;
  let skipped =
    0;
  let errors =
    0;

  for (const transaction of transactions) {
    try {
      const charge =
        transaction.billingCharge;

      /*
       * Controle individual de comunicação.
       *
       * false significa que este lançamento não deve gerar
       * e-mail automático, mesmo que a rotina global de
       * avisos esteja habilitada.
       */
      if (transaction.emailNotificationEnabled === false) {
        skipped += 1;
        results.push({
          transactionId:
            transaction.id,
          billingChargeId:
            charge?.id ||
            null,
          status:
            "SKIPPED",
          reason:
            "Envio de e-mail desativado para este lançamento.",
        });
        continue;
      }

      const client =
        transaction.client ||
        charge?.client ||
        null;

      if (!charge) {
        skipped += 1;
        results.push({
          transactionId:
            transaction.id,
          status:
            "SKIPPED",
          reason:
            "Transação sem cobrança vinculada.",
        });
        continue;
      }

      if (!client?.email) {
        skipped += 1;
        results.push({
          transactionId:
            transaction.id,
          billingChargeId:
            charge.id,
          status:
            "SKIPPED",
          reason:
            "Cliente sem e-mail cadastrado.",
        });
        continue;
      }

      if (!transaction.dueDate) {
        skipped += 1;
        results.push({
          transactionId:
            transaction.id,
          billingChargeId:
            charge.id,
          status:
            "SKIPPED",
          reason:
            "Transação sem vencimento.",
        });
        continue;
      }

      const noticeType =
        resolveFinanceNoticeType({
          today,
          dueDate:
            transaction.dueDate,
          lastNotificationAt:
            transaction.lastNotificationAt,
          // O limite vale só para avisos de atraso.
          notificationCount:
            transaction.overdueNotificationCount || 0,
          settings,
        });

      if (!noticeType) {
        skipped += 1;
        results.push({
          transactionId:
            transaction.id,
          billingChargeId:
            charge.id,
          status:
            "SKIPPED",
          reason:
            "Fora da janela de aviso configurada ou aviso já enviado hoje.",
          email:
            client.email,
        });
        continue;
      }

      if (financeChargeFirstSentToday(charge, today)) {
        skipped += 1;
        results.push({
          transactionId:
            transaction.id,
          billingChargeId:
            charge.id,
          status:
            "SKIPPED",
          reason:
            "Cobrança enviada ao cliente hoje; lembrete fica para outro dia.",
          email:
            client.email,
        });
        continue;
      }

      const publicUrl =
        getChargePublicUrl(charge);

      const amountText =
        formatCurrencyBRFromCents(
          requireCanonicalCents(
            charge.amountCents,
            "Valor da cobrança para aviso"
          )
        );

      const dueDateText =
        formatDueDateBR(
          transaction.dueDate
        );

      const subject =
        getFinanceNoticeSubject({
          noticeType,
          chargeType:
            charge.chargeType,
          dueDate:
            transaction.dueDate,
        });

      const intro =
        getFinanceNoticeIntro({
          noticeType,
          clientName:
            client.name,
          chargeDescription:
            charge.description,
          dueDate:
            transaction.dueDate,
        });

      const html = `
        <div style="font-family:Arial,sans-serif;background:#f4f7f5;padding:24px;">
          <div style="max-width:720px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid #dfe7e2;">
            <div style="background:#123c32;color:#ffffff;padding:24px;">
              <h1 style="margin:0;font-size:23px;">${escapeHtml(subject)}</h1>
              <p style="margin:8px 0 0;color:#d8f3e5;">
                ${escapeHtml(company.companyName || "AMAZONIKA Engenharia & Meio Ambiente")}
              </p>
            </div>

            <div style="padding:24px;color:#1f2937;">
              <p>Prezado(a) <strong>${escapeHtml(client.name)}</strong>,</p>

              <p style="line-height:1.65;">
                ${intro}
              </p>

              <div style="background:#f8fbf9;border:1px solid #dfe7e2;border-radius:14px;padding:16px;margin:18px 0;">
                <p><strong>Cobrança:</strong> ${escapeHtml(charge.description)}</p>
                <p><strong>Valor:</strong> ${escapeHtml(amountText)}</p>
                <p><strong>Vencimento:</strong> ${escapeHtml(dueDateText)}</p>
                <p><strong>Status:</strong> ${escapeHtml(charge.status)}</p>
              </div>

              <p style="text-align:center;margin:28px 0;">
                <a href="${escapeHtml(publicUrl)}" target="_blank"
                  style="display:inline-block;background:#0f4f3a;color:#ffffff;text-decoration:none;padding:14px 24px;border-radius:999px;font-weight:bold;">
                  Acessar cobrança
                </a>
              </p>

              <p style="font-size:13px;color:#66766e;line-height:1.5;">
                Caso o botão não funcione, copie e cole este endereço no navegador:<br/>
                ${escapeHtml(publicUrl)}
              </p>
            </div>
          </div>
        </div>
      `;

      /*
       * Reserva o aviso de hoje ANTES de enviar: só um ciclo
       * consegue marcar lastNotificationAt. Se dois ciclos rodarem
       * juntos (cron + botão "Enviar avisos"), o segundo desiste.
       */
      const claim =
        await prisma.financialTransaction.updateMany({
          where: {
            id:
              transaction.id,
            OR: [
              { lastNotificationAt: null },
              { lastNotificationAt: { lt: startOfLocalDay(today) } },
            ],
          },
          data: {
            lastNotificationAt:
              today,
          },
        });

      if (claim.count === 0) {
        skipped += 1;
        results.push({
          transactionId:
            transaction.id,
          billingChargeId:
            charge.id,
          status:
            "SKIPPED",
          reason:
            "Aviso de hoje já enviado por outro ciclo.",
          email:
            client.email,
        });
        continue;
      }

      let info: any;

      try {
        info =
          await transporter.sendMail({
            from:
              smtpFrom,
            to:
              client.email,
            subject,
            html,
          });
      } catch (sendError) {
        // Libera a reserva para a próxima tentativa.
        await prisma.financialTransaction.update({
          where: { id: transaction.id },
          data: { lastNotificationAt: transaction.lastNotificationAt },
        }).catch(() => undefined);
        throw sendError;
      }

      await prisma.financialTransaction.update({
        where: {
          id:
            transaction.id,
        },
        data: {
          lastNotificationAt:
            today,
          notificationCount: {
            increment:
              1,
          },
          ...(noticeType === "AVISO_APOS_VENCIMENTO" ||
          noticeType === "REPETICAO_AVISO_ATRASO"
            ? { overdueNotificationCount: { increment: 1 } }
            : {}),
        },
      });

      await prisma.billingCharge.update({
        where: {
          id:
            charge.id,
        },
        data: {
          status:
            charge.status === "EMITIDA"
              ? "ENVIADA"
              : charge.status,
          sentToClientAt:
            charge.sentToClientAt ||
            today,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId:
            null,
          userName:
            "SIS Amazonika",
          userEmail:
            null,
          userRole:
            "SYSTEM",
          action:
            "FINANCE_AUTO_CHARGE_NOTICE_SENT",
          entity:
            "FinancialTransaction",
          entityId:
            String(transaction.id),
          description:
            `Aviso automático de cobrança enviado para ${client.email}.`,
          metadata:
            JSON.stringify({
              transactionId:
                transaction.id,
              billingChargeId:
                charge.id,
              noticeType,
              messageId:
                info.messageId,
              accepted:
                info.accepted,
              rejected:
                info.rejected,
              publicUrl,
            }),
        },
      });

      sent += 1;

      results.push({
        transactionId:
          transaction.id,
        billingChargeId:
          charge.id,
        status:
          "SENT",
        reason:
          "Aviso enviado por e-mail.",
        noticeType,
        email:
          client.email,
        publicUrl,
      });
    } catch (error: any) {
      errors += 1;

      results.push({
        transactionId:
          transaction.id,
        billingChargeId:
          transaction.billingCharge?.id ||
          null,
        status:
          "ERROR",
        reason:
          error?.message ||
          "Erro ao enviar aviso automático.",
        email:
          transaction.client?.email ||
          transaction.billingCharge?.client?.email ||
          null,
      });
    }
  }

  return {
    today:
      formatDateOnly(today),
    checked:
      transactions.length,
    sent,
    skipped,
    errors,
    results,
    whatsapp,
  };
}

app.post(
  "/finance/auto-charges/send-notices",
  authMiddleware,
  requireRoles([
    "GERENTE",
    "PROGRAMADOR",
  ]),
  async (req: any, res) => {
    try {
      const result =
        await processFinanceAutoChargeEmailNotices();

      return res.json(result);
    } catch (error: any) {
      console.error(
        "Erro ao processar avisos automáticos de cobrança:",
        error
      );

      return res.status(500).json({
        message:
          error?.message ||
          "Erro ao processar avisos automáticos de cobrança.",
      });
    }
  }
);



function financeSchedulerLocalParts(
  date: Date,
  timeZone: string
) {
  const parts =
    new Intl.DateTimeFormat(
      "en-CA",
      {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }
    ).formatToParts(date);

  const values =
    Object.fromEntries(
      parts.map(
        (part) => [
          part.type,
          part.value,
        ]
      )
    );

  return {
    dateKey:
      `${values.year}-${values.month}-${values.day}`,

    hour:
      Number(values.hour),

    minute:
      Number(values.minute),
  };
}

function financeSchedulerDateKey(
  value: Date | null | undefined,
  timeZone: string
) {
  if (!value) {
    return null;
  }

  return financeSchedulerLocalParts(
    value,
    timeZone
  ).dateKey;
}

function shouldRunFinanceSchedulerJob(params: {
  now: Date;
  timeZone: string;
  hour: number;
  minute: number;
  lastStartedAt?: Date | null;
  lastCompletedAt?: Date | null;
  lastStatus?: string | null;
}) {
  const {
    now,
    timeZone,
    hour,
    minute,
    lastStartedAt,
    lastCompletedAt,
    lastStatus,
  } = params;

  const local =
    financeSchedulerLocalParts(
      now,
      timeZone
    );

  const currentMinutes =
    local.hour * 60 +
    local.minute;

  const scheduledMinutes =
    hour * 60 +
    minute;

  if (
    currentMinutes <
    scheduledMinutes
  ) {
    return {
      shouldRun:
        false,

      reason:
        "Horário programado ainda não alcançado.",
    };
  }

  const completedToday =
    financeSchedulerDateKey(
      lastCompletedAt,
      timeZone
    ) ===
    local.dateKey;

  if (
    completedToday &&
    lastStatus ===
      "SUCCESS"
  ) {
    return {
      shouldRun:
        false,

      reason:
        "Execução de hoje já concluída com sucesso.",
    };
  }

  /*
   * Proteção contra concorrência.
   *
   * Depois de uma tentativa com erro/parcial,
   * o scheduler aguarda 30 minutos antes
   * de uma nova tentativa.
   */
  if (
    lastStartedAt &&
    financeSchedulerDateKey(
      lastStartedAt,
      timeZone
    ) ===
      local.dateKey
  ) {
    const elapsed =
      now.getTime() -
      lastStartedAt.getTime();

    if (
      elapsed <
      30 * 60 * 1000
    ) {
      return {
        shouldRun:
          false,

        reason:
          "Execução recente; aguardando janela de segurança.",
      };
    }
  }

  return {
    shouldRun:
      true,

    reason:
      completedToday
        ? "Nova tentativa autorizada após falha ou execução parcial."
        : "Job elegível para execução.",
  };
}


async function processFinanceSchedulerTick() {
  const settings =
    await getFinanceAutoChargeSettings();

  const now =
    new Date();

  const timeZone =
    normalizeFinanceSchedulerTimeZone(
      settings.schedulerTimeZone,
      "America/Belem"
    );

  const local =
    financeSchedulerLocalParts(
      now,
      timeZone
    );

  const result: any = {
    automationEnabled:
      settings.enabled,

    timeZone,

    localDate:
      local.dateKey,

    localTime:
      `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`,

    charge:
      null,

    notices:
      null,
  };

  try {
    result.reconciliation =
      await processFinanceBbReconciliation();
  } catch (error: any) {
    result.reconciliation = {
      executed: false,
      error: error?.message || String(error),
    };
  }

  // Demandas: alertas e resumo diário por WhatsApp.
  try {
    result.demands =
      await processDemandAlerts(prisma, now);
  } catch (error: any) {
    result.demands = {
      executed: false,
      error: error?.message || String(error),
    };
  }

  if (!settings.enabled) {
    result.charge = {
      executed:
        false,

      reason:
        "Automação financeira desativada.",
    };

    result.notices = {
      executed:
        false,

      reason:
        "Automação financeira desativada.",
    };

    return result;
  }

  /*
   * ============================================
   * COBRANÇAS
   * ============================================
   */

  const chargeDecision =
    shouldRunFinanceSchedulerJob({
      now,
      timeZone,

      hour:
        settings.chargeRunHour,

      minute:
        settings.chargeRunMinute,

      lastStartedAt:
        settings.lastChargeRunStartedAt,

      lastCompletedAt:
        settings.lastChargeRunCompletedAt,

      lastStatus:
        settings.lastChargeRunStatus,
    });

  // Reserva atômica: se outro ciclo já marcou o início, este desiste.
  const chargeClaim =
    chargeDecision.shouldRun
      ? await prisma.financeAutoChargeSettings.updateMany({
          where: {
            id: 1,
            lastChargeRunStartedAt:
              settings.lastChargeRunStartedAt ?? null,
          },

          data: {
            lastChargeRunStartedAt:
              now,

            lastChargeRunStatus:
              "RUNNING",
          },
        })
      : { count: 0 };

  if (chargeClaim.count > 0) {
    try {
      const chargeResult =
        await processFinanceAutoCharges();

      const status =
        chargeResult.errors > 0
          ? "PARTIAL"
          : "SUCCESS";

      await prisma.financeAutoChargeSettings.update({
        where: {
          id: 1,
        },

        data: {
          lastChargeRunCompletedAt:
            new Date(),

          lastChargeRunStatus:
            status,

          lastChargeRunSummary:
            JSON.stringify(
              chargeResult
            ),
        },
      });

      result.charge = {
        executed:
          true,

        status,

        result:
          chargeResult,
      };
    } catch (error: any) {
      const message =
        String(
          error?.message ||
          "Erro desconhecido na emissão automática."
        ).slice(
          0,
          2000
        );

      await prisma.financeAutoChargeSettings.update({
        where: {
          id: 1,
        },

        data: {
          lastChargeRunCompletedAt:
            new Date(),

          lastChargeRunStatus:
            "ERROR",

          lastChargeRunSummary:
            JSON.stringify({
              error:
                message,
            }),
        },
      });

      result.charge = {
        executed:
          true,

        status:
          "ERROR",

        error:
          message,
      };
    }
  } else {
    result.charge = {
      executed:
        false,

      reason:
        chargeDecision.shouldRun ? "Outro ciclo já iniciou esta rotina." : chargeDecision.reason,
    };
  }

  /*
   * ============================================
   * AVISOS
   * ============================================
   */

  const refreshed =
    await getFinanceAutoChargeSettings();

  const noticeDecision =
    shouldRunFinanceSchedulerJob({
      now,
      timeZone,

      hour:
        refreshed.noticeRunHour,

      minute:
        refreshed.noticeRunMinute,

      lastStartedAt:
        refreshed.lastNoticeRunStartedAt,

      lastCompletedAt:
        refreshed.lastNoticeRunCompletedAt,

      lastStatus:
        refreshed.lastNoticeRunStatus,
    });

  // Reserva atômica: se outro ciclo já marcou o início, este desiste.
  const noticeClaim =
    noticeDecision.shouldRun
      ? await prisma.financeAutoChargeSettings.updateMany({
          where: {
            id: 1,
            lastNoticeRunStartedAt:
              refreshed.lastNoticeRunStartedAt ?? null,
          },

          data: {
            lastNoticeRunStartedAt:
              now,

            lastNoticeRunStatus:
              "RUNNING",
          },
        })
      : { count: 0 };

  if (noticeClaim.count > 0) {
    try {
      const noticeResult =
        await processFinanceAutoChargeEmailNotices();

      const status =
        noticeResult.errors > 0
          ? "PARTIAL"
          : "SUCCESS";

      await prisma.financeAutoChargeSettings.update({
        where: {
          id: 1,
        },

        data: {
          lastNoticeRunCompletedAt:
            new Date(),

          lastNoticeRunStatus:
            status,

          lastNoticeRunSummary:
            JSON.stringify(
              noticeResult
            ),
        },
      });

      result.notices = {
        executed:
          true,

        status,

        result:
          noticeResult,
      };
    } catch (error: any) {
      const message =
        String(
          error?.message ||
          "Erro desconhecido nos avisos automáticos."
        ).slice(
          0,
          2000
        );

      await prisma.financeAutoChargeSettings.update({
        where: {
          id: 1,
        },

        data: {
          lastNoticeRunCompletedAt:
            new Date(),

          lastNoticeRunStatus:
            "ERROR",

          lastNoticeRunSummary:
            JSON.stringify({
              error:
                message,
            }),
        },
      });

      result.notices = {
        executed:
          true,

        status:
          "ERROR",

        error:
          message,
      };
    }
  } else {
    result.notices = {
      executed:
        false,

      reason:
        noticeDecision.shouldRun ? "Outro ciclo já iniciou esta rotina." : noticeDecision.reason,
    };
  }

  return result;
}


function validateCronSecret(req: any, res: any) {
  const expected =
    process.env.CRON_SECRET;

  if (!expected) {
    res.status(500).json({
      message:
        "CRON_SECRET não configurado no servidor.",
    });

    return false;
  }

  const received =
    String(
      req.headers["x-cron-secret"] ||
      req.headers["x-internal-cron-secret"] ||
      ""
    );

  if (!received || received !== expected) {
    res.status(401).json({
      message:
        "Chave de cron inválida.",
    });

    return false;
  }

  return true;
}

app.post(
  "/internal/cron/finance-scheduler-tick",
  async (req: any, res) => {
    try {
      if (!validateCronSecret(req, res)) {
        return;
      }

      const result =
        await processFinanceSchedulerTick();

      const hasExecution =
        Boolean(
          result?.charge?.executed ||
          result?.notices?.executed
        );

      if (hasExecution) {
        await prisma.auditLog.create({
          data: {
            userId:
              null,

            userName:
              "CRON",

            userEmail:
              null,

            userRole:
              "SYSTEM",

            action:
              "CRON_FINANCE_SCHEDULER_TICK",

            entity:
              "FinanceAutoChargeSettings",

            entityId:
              "1",

            description:
              "Scheduler financeiro executou uma ou mais rotinas automáticas.",

            metadata:
              JSON.stringify(
                result
              ),
          },
        });
      }

      return res.json({
        ok:
          true,

        source:
          "CRON",

        job:
          "finance-scheduler-tick",

        ...result,
      });
    } catch (error: any) {
      console.error(
        "Erro no scheduler financeiro:",
        error
      );

      return res.status(500).json({
        ok:
          false,

        message:
          error?.message ||
          "Erro no scheduler financeiro.",
      });
    }
  }
);


app.post(
  "/internal/cron/finance-auto-charges",
  async (req: any, res) => {
    try {
      if (!validateCronSecret(req, res)) {
        return;
      }

      const result =
        await processFinanceAutoCharges();

      await prisma.auditLog.create({
        data: {
          userId:
            null,
          userName:
            "CRON",
          userEmail:
            null,
          userRole:
            "SYSTEM",
          action:
            "CRON_FINANCE_AUTO_CHARGES",
          entity:
            "FinancialTransaction",
          entityId:
            "AUTO",
          description:
            "Cron executou o processamento automático de cobranças financeiras.",
          metadata:
            JSON.stringify(result),
        },
      });

      return res.json({
        ok:
          true,
        source:
          "CRON",
        job:
          "finance-auto-charges",
        ...result,
      });
    } catch (error: any) {
      console.error(
        "Erro no cron de cobranças automáticas:",
        error
      );

      return res.status(500).json({
        ok:
          false,
        message:
          error?.message ||
          "Erro no cron de cobranças automáticas.",
      });
    }
  }
);

app.post(
  "/internal/cron/finance-auto-charge-notices",
  async (req: any, res) => {
    try {
      if (!validateCronSecret(req, res)) {
        return;
      }

      const result =
        await processFinanceAutoChargeEmailNotices();

      await prisma.auditLog.create({
        data: {
          userId:
            null,
          userName:
            "CRON",
          userEmail:
            null,
          userRole:
            "SYSTEM",
          action:
            "CRON_FINANCE_AUTO_CHARGE_NOTICES",
          entity:
            "FinancialTransaction",
          entityId:
            "AUTO",
          description:
            "Cron executou o envio automático de avisos financeiros.",
          metadata:
            JSON.stringify(result),
        },
      });

      return res.json({
        ok:
          true,
        source:
          "CRON",
        job:
          "finance-auto-charge-notices",
        ...result,
      });
    } catch (error: any) {
      console.error(
        "Erro no cron de avisos automáticos de cobrança:",
        error
      );

      return res.status(500).json({
        ok:
          false,
        message:
          error?.message ||
          "Erro no cron de avisos automáticos de cobrança.",
      });
    }
  }
);


/*
 * Primeira versão deliberadamente manual.
 *
 * Depois de validada, esta mesma função será executada
 * pelo agendador automático.
 */
app.get(
  "/finance/transactions/:id/charge-readiness",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const id =
        Number(req.params.id);

      if (
        !Number.isInteger(id) ||
        id <= 0
      ) {
        return res.status(400).json({
          message:
            "Lançamento financeiro inválido.",
        });
      }

      const transaction =
        await prisma.financialTransaction.findUnique({
          where: {
            id,
          },

          include: {
            client: true,

            protocol: {
              include: {
                client: true,
              },
            },

            billingCharge: true,
          },
        });

      if (!transaction) {
        return res.status(404).json({
          message:
            "Lançamento financeiro não encontrado.",
        });
      }

      const client =
        transaction.client ||
        transaction.protocol?.client ||
        null;

      const missing: string[] = [];

      if (!client) {
        missing.push("client");
      } else {
        if (!String(client.name || "").trim()) {
          missing.push("name");
        }

        if (
          !isValidFinancePixDocument(
            client.cpfCnpj
          )
        ) {
          missing.push("cpfCnpj");
        }

        if (
          transaction.emailNotificationEnabled !==
            false &&
          !String(client.email || "").trim()
        ) {
          missing.push("email");
        }
      }

      const blockers: string[] = [];

      if (transaction.status !== "PENDENTE") {
        blockers.push(
          "A obrigação não está pendente."
        );
      }

      if (
        transaction.type !== "ENTRADA" &&
        transaction.type !== "PARCELA"
      ) {
        blockers.push(
          "O tipo do lançamento não permite cobrança."
        );
      }

      const hasReusableCancelledCharge =
        transaction.billingCharge?.status ===
          "CANCELADA" &&
        !transaction.providerTxId;

      if (
        transaction.providerTxId ||
        (
          transaction.billingCharge &&
          !hasReusableCancelledCharge
        )
      ) {
        blockers.push(
          "A obrigação já possui evidência de cobrança bancária."
        );
      }

      const dueDate =
        transaction.dueDate
          ? new Date(transaction.dueDate)
          : null;

      if (
        !dueDate ||
        Number.isNaN(dueDate.getTime())
      ) {
        blockers.push(
          "A obrigação não possui vencimento válido."
        );
      } else {
        /*
         * Datas de vencimento são datas civis.
         * A comparação deve usar o dia operacional de Macapá,
         * sem deixar o timezone do servidor deslocar a data.
         */
        const todayKey =
          new Intl.DateTimeFormat(
            "en-CA",
            {
              timeZone:
                "America/Belem",
              year:
                "numeric",
              month:
                "2-digit",
              day:
                "2-digit",
            }
          ).format(
            new Date()
          );

        const dueDateKey =
          dueDate
            .toISOString()
            .slice(0, 10);

        if (dueDateKey < todayKey) {
          blockers.push(
            "A obrigação está vencida. Reprograme o vencimento antes de emitir a cobrança."
          );
        }
      }

      return res.json({
        ready:
          missing.length === 0 &&
          blockers.length === 0,

        transactionId:
          transaction.id,

        emailNotificationEnabled:
          transaction.emailNotificationEnabled !==
          false,

        missing,
        blockers,

        client: client
          ? {
              id:
                client.id,

              name:
                client.name,

              personType:
                client.personType,

              cpfCnpj:
                client.cpfCnpj,

              email:
                client.email,

              phone:
                client.phone,

              whatsapp:
                client.whatsapp,
            }
          : null,
      });
    } catch (error) {
      console.error(
        "Erro ao validar dados para cobrança financeira:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao validar os dados necessários para cobrança.",
      });
    }
  }
);

app.post(
  "/finance/auto-charges/process",
  authMiddleware,
  requireRoles([
    "GERENTE",
    "PROGRAMADOR",
  ]),
  async (req: any, res) => {
    try {
      const daysAheadRaw =
        req.body?.daysAhead ??
        req.query?.daysAhead ??
        7;

      const daysAhead =
        Number(
          daysAheadRaw
        );

      if (
        !Number.isFinite(
          daysAhead
        ) ||
        daysAhead < 0 ||
        daysAhead > 60
      ) {
        return res
          .status(400)
          .json({
            message:
              "daysAhead deve estar entre 0 e 60.",
          });
      }

      const transactionIdRaw =
        req.body?.transactionId ??
        req.query?.transactionId ??
        null;

      const transactionId =
        transactionIdRaw === null ||
        transactionIdRaw === undefined ||
        transactionIdRaw === ""
          ? null
          : Number(transactionIdRaw);

      if (
        transactionId !== null &&
        (
          !Number.isInteger(transactionId) ||
          transactionId <= 0
        )
      ) {
        return res.status(400).json({
          message:
            "transactionId deve ser um inteiro positivo.",
        });
      }

      const dryRunRaw =
        req.body?.dryRun ??
        req.query?.dryRun ??
        false;

      const dryRun =
        dryRunRaw === true ||
        String(dryRunRaw).toLowerCase() === "true" ||
        String(dryRunRaw) === "1";

      const manualRaw =
        req.body?.manual ??
        req.query?.manual ??
        false;

      const manual =
        manualRaw === true ||
        String(manualRaw).toLowerCase() === "true" ||
        String(manualRaw) === "1";

      if (
        manual &&
        transactionId === null
      ) {
        return res.status(400).json({
          message:
            "O processamento manual exige transactionId.",
        });
      }

      const result =
        await processFinanceAutoCharges({
          daysAhead,
          transactionId:
            transactionId || undefined,
          dryRun,
          manual,
        });

      await prisma.auditLog.create({
        data: {
          userId:
            req.user?.id ||
            null,

          userName:
            req.user?.name ||
            null,

          userEmail:
            req.user?.email ||
            null,

          userRole:
            req.user?.role ||
            null,

          action:
            manual
              ? "PROCESS_FINANCE_CHARGE_NOW"
              : "PROCESS_FINANCE_AUTO_CHARGES",

          entity:
            "FinancialTransaction",

          entityId:
            transactionId !== null
              ? String(transactionId)
              : null,

          description:
            `Processamento manual das cobranças automáticas financeiras. Criadas: ${result.created}; ignoradas: ${result.skipped}; erros: ${result.errors}.`,

          metadata:
            JSON.stringify(
              result
            ),
        },
      });

      return res.json(
        result
      );
    } catch (error: any) {
      console.error(
        "Erro no processamento das cobranças automáticas:",
        error
      );

      return res
        .status(500)
        .json({
          message:
            error?.response
              ?.data?.detail ||
            error?.response
              ?.data?.message ||
            error?.message ||
            "Erro ao processar cobranças automáticas.",
        });
    }
  }
);

// ==========================================================
// FINANCEIRO V2 — AUTO CHARGE BB PIX — END
// ==========================================================


// ------------------------------------------------------
// CATEGORIAS FINANCEIRAS
// ------------------------------------------------------

app.get(
  "/finance/categories",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR", "SECRETARIA"]),
  async (_req, res) => {
    const categories = await prisma.financialCategory.findMany({
      orderBy: [{ type: "asc" }, { name: "asc" }],
    });

    return res.json(categories);
  }
);

app.post(
  "/finance/categories",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const { name, type, color, active } = req.body;

    if (!name || !type) {
      return res.status(400).json({
        message: "Nome e tipo da categoria são obrigatórios.",
      });
    }

    const category = await prisma.financialCategory.upsert({
      where: {
        name_type: {
          name: String(name).trim(),
          type,
        },
      },
      update: {
        color: color || undefined,
        active: active === undefined ? true : Boolean(active),
      },
      create: {
        name: String(name).trim(),
        type,
        color: color || "#64748b",
        active: active === undefined ? true : Boolean(active),
      },
    });

    return res.status(201).json(category);
  }
);

// ------------------------------------------------------
// RESUMO FINANCEIRO
// ------------------------------------------------------

app.get(
  "/finance/summary",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const month = getFinanceMonth(req);

    const transactions = await prisma.financialTransaction.findMany({
      where: {
        competenceMonth: month,
      },
      include: {
        category: true,
        protocol: {
          include: {
            client: true,
            serviceType: true,
          },
        },
      },
      orderBy: {
        dueDate: "desc",
      },
    });

    const fixedCosts = await prisma.fixedCost.findMany({
      where: {
        active: true,
      },
      include: {
        category: true,
      },
    });

    const salaries = await prisma.employeeSalary.findMany({
      where: {
        active: true,
      },
      include: {
        category: true,
      },
    });

    const receitaTypes = ["ENTRADA", "PARCELA"];



    const sumHistorical = (items: typeof transactions, label: string) =>
      sumOperationalMoney(items, {
        legacyClassification: "LEGACY_CONFIRMED",
        label,
      });

    const entradasCents = sumHistorical(
      transactions.filter((item) => receitaTypes.includes(item.type) && item.status !== "CANCELADO"),
      "Entrada"
    );
    const saidasLancadasCents = sumHistorical(
      transactions.filter((item) => item.type === "SAIDA" && item.status !== "CANCELADO"),
      "Saída lançada"
    );
    const entradasRecebidasCents = sumHistorical(
      transactions.filter((item) => receitaTypes.includes(item.type) && item.status === "PAGO"),
      "Entrada recebida"
    );
    const entradasPendentesCents = sumHistorical(
      transactions.filter((item) => receitaTypes.includes(item.type) && item.status === "PENDENTE"),
      "Entrada pendente"
    );
    const saidasPagasCents = sumHistorical(
      transactions.filter((item) => item.type === "SAIDA" && item.status === "PAGO"),
      "Saída paga"
    );
    const saidasPendentesCents = sumHistorical(
      transactions.filter((item) => item.type === "SAIDA" && item.status === "PENDENTE"),
      "Saída pendente"
    );
    const custoFixoMensalCents = sumOperationalMoney(fixedCosts, {
      legacyClassification: "LEGACY_CONFIRMED",
      label: "Custo fixo",
    });
    const salariosMensaisCents = sumOperationalMoney(salaries, {
      legacyClassification: "LEGACY_CONFIRMED",
      label: "Salário",
    });
    const saidasProjetadasCents = assertMoneyCents(
      saidasLancadasCents + custoFixoMensalCents + salariosMensaisCents
    );
    const resultadoPrevistoCents = assertMoneyCents(entradasCents - saidasProjetadasCents);
    const resultadoRealizadoCents = assertMoneyCents(
      entradasRecebidasCents - saidasPagasCents
    );

    const byCategory = transactions.reduce((acc: any[], item) => {
      const categoryName = item.category?.name || "Sem categoria";
      const existing = acc.find(
        (row) => row.category === categoryName && row.type === item.type
      );

      if (existing) {
        existing.amountCents += confirmedHistoricalAmountCents(item, "Categoria financeira");
        existing.amount = legacyDecimalReais(existing.amountCents);
        existing.count += 1;
      } else {
        const amountCents = confirmedHistoricalAmountCents(item, "Categoria financeira");
        acc.push({
          category: categoryName,
          type: item.type,
          amountCents,
          // LEGACY: reais derivados somente para o frontend atual.
          amount: legacyDecimalReais(amountCents),
          count: 1,
          color: item.category?.color || "#64748b",
        });
      }

      return acc;
    }, []);

    return res.json({
      month,

      entradasCents,
      entradasRecebidasCents,
      entradasPendentesCents,
      saidasLancadasCents,
      saidasPagasCents,
      saidasPendentesCents,
      custoFixoMensalCents,
      salariosMensaisCents,
      saidasProjetadasCents,
      resultadoPrevistoCents,
      resultadoRealizadoCents,

      // LEGACY: reais derivados na fronteira para compatibilidade temporária.
      entradas: legacyDecimalReais(entradasCents),
      entradasRecebidas: legacyDecimalReais(entradasRecebidasCents),
      entradasPendentes: legacyDecimalReais(entradasPendentesCents),
      saidasLancadas: legacyDecimalReais(saidasLancadasCents),
      saidasPagas: legacyDecimalReais(saidasPagasCents),
      saidasPendentes: legacyDecimalReais(saidasPendentesCents),
      custoFixoMensal: legacyDecimalReais(custoFixoMensalCents),
      salariosMensais: legacyDecimalReais(salariosMensaisCents),
      saidasProjetadas: legacyDecimalReais(saidasProjetadasCents),
      resultadoPrevisto: legacyDecimalReais(resultadoPrevistoCents),
      resultadoRealizado: legacyDecimalReais(resultadoRealizadoCents),

      transactionCount: transactions.length,
      fixedCostCount: fixedCosts.length,
      salaryCount: salaries.length,

      byCategory,
    });
  }
);

// ------------------------------------------------------
// TRANSAÇÕES FINANCEIRAS
// ------------------------------------------------------

app.get(
  "/finance/transactions",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR", "SECRETARIA"]),
  async (req: any, res) => {
    const baseWhere = buildFinancialWhere(req);

    // Secretária não vê lançamentos de salário.
    const where =
      req.user?.role === "SECRETARIA"
        ? { AND: [baseWhere, { source: { not: "SALARIO" as const } }] }
        : baseWhere;

    const transactions = await prisma.financialTransaction.findMany({
      where,
      orderBy: {
        dueDate: "desc",
      },
      include: {
        category: true,
        catalogService: true,

        billingCharge: {
          select: {
            id: true,
            contractId: true,
            chargeType: true,
            status: true,
            paidAt: true,
            amount: true,
            dueDate: true,
            installmentNumber: true,
            totalInstallments: true,
          },
        },

        protocol: {
          include: {
            client: true,
            serviceType: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    return res.json(transactions);
  }
);

app.post(
  "/finance/transactions",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR", "SECRETARIA"]),
  async (req: any, res) => {
    try {
      const {
        type,
        source,
        status,
        categoryId,
        protocolId,
        clientId,
        catalogServiceId,
        description,

        /*
         * NOVA REGRA:
         * amount = valor TOTAL do serviço.
         */
        amount,

        dueDate,
        paidAt,
        competenceMonth,
        clientName,
        notes,

        /*
         * FINANCEIRO V2
         */
        entryAmount,
        entryStatus,
        entryDueDate,
        entryPaidAt,
        entryAutoChargeEnabled,
        entryEmailNotificationEnabled,

        installments,

        // Lançamento simples também pode solicitar cobrança.
        autoChargeEnabled,
        emailNotificationEnabled,
      } = req.body;

      if (
        req.user?.role === "SECRETARIA" &&
        source === "SALARIO"
      ) {
        return res.status(403).json({
          message:
            "Lançamentos de salário são feitos pelos gestores.",
        });
      }

      if (
        !type ||
        !source ||
        !description ||
        amount === undefined ||
        amount === null
      ) {
        return res.status(400).json({
          message:
            "Tipo, origem, descrição e valor total são obrigatórios.",
        });
      }

      const totalAmountCents =
        assertPrismaIntCents(
          parseReaisInput(String(amount), "en-US")
        );

      // Espelho legado em reais inteiros durante a transição.
      const totalAmount =
        toIntMoney(amount);

      if (totalAmountCents <= 0) {
        return res.status(400).json({
          message:
            "Informe um valor total maior que zero.",
        });
      }

      /*
       * --------------------------------------------------
       * CLIENTE
       * --------------------------------------------------
       */

      let selectedClient:
        | {
            id: number;
            name: string;
          }
        | null = null;

      if (clientId) {
        selectedClient =
          await prisma.client.findUnique({
            where: {
              id: Number(clientId),
            },

            select: {
              id: true,
              name: true,
            },
          });

        if (!selectedClient) {
          return res.status(404).json({
            message:
              "Cliente selecionado não foi encontrado.",
          });
        }
      }

      const finalClientName =
        selectedClient?.name ||
        clientName ||
        null;

      /*
       * --------------------------------------------------
       * COBRANÇA AUTOMÁTICA — CLIENTE OBRIGATÓRIO
       * --------------------------------------------------
       *
       * Para controle financeiro manual, clientName livre
       * continua aceito.
       *
       * Para Pix automático, exigimos Client real.
       */
      const automaticChargeRequested =
        Boolean(autoChargeEnabled) ||
        Boolean(entryAutoChargeEnabled) ||
        (
          Array.isArray(installments) &&
          installments.some(
            (item: any) =>
              Boolean(
                item?.autoChargeEnabled
              )
          )
        );

      if (
        automaticChargeRequested &&
        !selectedClient
      ) {
        return res.status(400).json({
          message:
            "Cobrança automática exige um cliente cadastrado e selecionado.",
        });
      }

      /*
       * --------------------------------------------------
       * DETECTA NOVO PLANO FINANCEIRO
       * --------------------------------------------------
       */

      const hasFinancialPlan =
        entryAmount !== undefined ||
        Array.isArray(installments);

      /*
       * --------------------------------------------------
       * MODO SIMPLES
       * Um único lançamento, sem composição financeira.
       * --------------------------------------------------
       */

      if (!hasFinancialPlan) {
        const finalDueDate =
          normalizeNullableDate(
            dueDate
          );

        const finalPaidAt =
          normalizeNullableDate(
            paidAt
          );

        const transaction =
          await prisma.financialTransaction.create({
            data: {
              type,
              source,

              status:
                status ||
                "PENDENTE",

              categoryId:
                categoryId
                  ? Number(categoryId)
                  : null,

              protocolId:
                protocolId
                  ? Number(protocolId)
                  : null,

              clientId:
                clientId
                  ? Number(clientId)
                  : null,

              catalogServiceId:
                catalogServiceId
                  ? Number(catalogServiceId)
                  : null,

              description:
                String(
                  description
                ).trim(),

              amount:
                totalAmount,
              amountCents:
                totalAmountCents,

              dueDate:
                finalDueDate,

              paidAt:
                status === "PAGO"
                  ? finalPaidAt ||
                    new Date()
                  : finalPaidAt,

              competenceMonth:
                competenceMonth ||
                getCompetenceMonthFromDate(
                  finalDueDate ||
                    finalPaidAt ||
                    new Date()
                ),

              clientName:
                finalClientName,

              notes:
                notes ||
                null,

              createdById:
                req.user?.id ||
                null,

              autoChargeEnabled:
                (type === "ENTRADA" || type === "PARCELA") &&
                status !== "PAGO" &&
                Boolean(autoChargeEnabled),

              emailNotificationEnabled:
                emailNotificationEnabled !== false,

              paymentProvider:
                (type === "ENTRADA" || type === "PARCELA") &&
                status !== "PAGO" &&
                autoChargeEnabled
                  ? "BANCO_DO_BRASIL"
                  : null,

              chargeStatus:
                (type === "ENTRADA" || type === "PARCELA") &&
                status !== "PAGO" &&
                autoChargeEnabled
                  ? "PENDING"
                  : null,
            },

            include: {
              category: true,

              protocol: {
                include: {
                  client: true,
                  serviceType: true,
                },
              },

              createdBy: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                },
              },
            },
          });

        await prisma.auditLog.create({
          data: {
            userId:
              req.user?.id ||
              null,

            userName:
              req.user?.name ||
              null,

            userEmail:
              req.user?.email ||
              null,

            userRole:
              req.user?.role ||
              null,

            action:
              "CREATE_FINANCIAL_TRANSACTION",

            entity:
              "FinancialTransaction",

            entityId:
              String(
                transaction.id
              ),

            description:
              `Transação financeira criada: ${transaction.description}.`,

            metadata:
              JSON.stringify({
                totalAmount:
                  transaction.amount,

                mode:
                  "SINGLE",
              }),
          },
        });

        return res
          .status(201)
          .json(transaction);
      }

      /*
       * --------------------------------------------------
       * MODO COMPOSTO
       * Valor total + entrada + parcelas futuras
       * --------------------------------------------------
       */

      const finalEntryAmountCents =
        entryAmount !== undefined &&
        entryAmount !== null &&
        entryAmount !== ""
          ? assertPrismaIntCents(
              parseReaisInput(String(entryAmount), "en-US")
            )
          : 0;

      if (
        finalEntryAmountCents < 0 ||
        finalEntryAmountCents >
          totalAmountCents
      ) {
        return res.status(400).json({
          message:
            "O valor da entrada é inválido.",
        });
      }

      // Compatibility mirror only, derived after canonical validation.
      const finalEntryAmount =
        toIntMoney(finalEntryAmountCents / 100);

      const normalizedInstallments:
        Array<{
          amount: number;
          amountCents: number;
          dueDate: Date;
          autoChargeEnabled: boolean;
          emailNotificationEnabled: boolean;
        }> = [];

      if (
        Array.isArray(
          installments
        )
      ) {
        for (
          let index = 0;
          index <
          installments.length;
          index += 1
        ) {
          const raw =
            installments[
              index
            ] || {};

          const installmentAmountCents =
            assertPrismaIntCents(
              parseReaisInput(String(raw.amount), "en-US")
            );
          const installmentAmount =
            toIntMoney(raw.amount);

          if (
            installmentAmountCents <=
            0
          ) {
            return res.status(400).json({
              message:
                `Informe um valor válido para a parcela ${index + 1}.`,
            });
          }

          const installmentDueDate =
            normalizeNullableDate(
              raw.dueDate
            );

          if (
            !installmentDueDate
          ) {
            return res.status(400).json({
              message:
                `Informe o vencimento da parcela ${index + 1}.`,
            });
          }

          normalizedInstallments.push({
            amount:
              installmentAmount,
            amountCents:
              installmentAmountCents,

            dueDate:
              installmentDueDate,

            autoChargeEnabled:
              Boolean(
                raw.autoChargeEnabled
              ),

            emailNotificationEnabled:
              raw.emailNotificationEnabled !== false,
          });
        }
      }

      /*
       * --------------------------------------------------
       * VALIDAÇÃO CONTÁBIL
       * --------------------------------------------------
       */

      const installmentsTotal =
        normalizedInstallments.reduce(
          (
            accumulator,
            item
          ) =>
            accumulator +
            item.amountCents,
          0
        );

      const distributedTotal =
        finalEntryAmountCents +
        installmentsTotal;

      if (
        distributedTotal !==
        totalAmountCents
      ) {
        const difference =
          totalAmountCents -
          distributedTotal;

        return res.status(400).json({
          message:
            difference > 0
              ? `Ainda existem R$ ${(difference / 100).toLocaleString(
                  "pt-BR",
                  {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  }
                )} a distribuir entre entrada e parcelas.`
              : `A soma da entrada e das parcelas excede o valor total em R$ ${(
                  Math.abs(
                    difference
                  ) / 100
                ).toLocaleString(
                  "pt-BR",
                  {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  }
                )}.`,
        });
      }

      if (
        finalEntryAmountCents === 0 &&
        normalizedInstallments.length ===
          0
      ) {
        return res.status(400).json({
          message:
            "Informe a entrada ou ao menos uma parcela.",
        });
      }

      /*
       * Grupo financeiro comum.
       */
      const installmentGroupId =
        [
          "FIN",
          Date.now(),
          Math.random()
            .toString(36)
            .slice(2, 10)
            .toUpperCase(),
        ].join("-");

      const totalFutureInstallments =
        normalizedInstallments.length;

      const created =
        await prisma.$transaction(
          async (tx) => {
            const result = [];

            /*
             * ------------------------------------------------
             * ENTRADA
             * installmentNumber = 0
             * Isso permite diferenciá-la claramente
             * das parcelas futuras.
             * ------------------------------------------------
             */

            if (
              finalEntryAmountCents >
              0
            ) {
              const finalEntryDueDate =
                normalizeNullableDate(
                  entryDueDate ||
                    dueDate
                );

              if (
                !finalEntryDueDate
              ) {
                throw new Error(
                  "Informe o vencimento da entrada."
                );
              }

              const finalEntryStatus =
                entryStatus ||
                status ||
                "PENDENTE";

              const finalEntryPaidAt =
                finalEntryStatus ===
                "PAGO"
                  ? normalizeNullableDate(
                      entryPaidAt ||
                        paidAt
                    ) ||
                    new Date()
                  : null;

              const entry =
                await tx.financialTransaction.create({
                  data: {
                    type,
                    source,

                    status:
                      finalEntryStatus,

                    categoryId:
                      categoryId
                        ? Number(
                            categoryId
                          )
                        : null,

                    protocolId:
                      protocolId
                        ? Number(
                            protocolId
                          )
                        : null,

                    clientId:
                      clientId
                        ? Number(
                            clientId
                          )
                        : null,

                    catalogServiceId:
                      catalogServiceId
                        ? Number(
                            catalogServiceId
                          )
                        : null,

                    description:
                      String(
                        description
                      ).trim(),

                    amount:
                      finalEntryAmount,
                    amountCents:
                      finalEntryAmountCents,

                    dueDate:
                      finalEntryDueDate,

                    paidAt:
                      finalEntryPaidAt,

                    competenceMonth:
                      financeCompetenceFromDate(
                        finalEntryDueDate
                      ),

                    clientName:
                      finalClientName,

                    notes:
                      notes ||
                      null,

                    installmentGroupId,

                    /*
                     * ZERO = ENTRADA
                     */
                    installmentNumber:
                      0,

                    totalInstallments:
                      totalFutureInstallments,

                    createdById:
                      req.user?.id ||
                      null,

                    autoChargeEnabled:
                      finalEntryStatus !==
                        "PAGO" &&
                      Boolean(
                        entryAutoChargeEnabled
                      ),

                    emailNotificationEnabled:
                      entryEmailNotificationEnabled !== false,

                    paymentProvider:
                      finalEntryStatus !==
                        "PAGO" &&
                      entryAutoChargeEnabled
                        ? "BANCO_DO_BRASIL"
                        : null,

                    chargeStatus:
                      finalEntryStatus !==
                        "PAGO" &&
                      entryAutoChargeEnabled
                        ? "PENDING"
                        : null,
                  },
                });

              result.push(entry);
            }

            /*
             * ------------------------------------------------
             * PARCELAS FUTURAS
             * ------------------------------------------------
             */

            for (
              let index = 0;
              index <
              normalizedInstallments.length;
              index += 1
            ) {
              const plan =
                normalizedInstallments[
                  index
                ];

              const installment =
                await tx.financialTransaction.create({
                  data: {
                    // Uma obrigação futura do plano é semanticamente
                    // uma PARCELA, independentemente do tipo usado
                    // para iniciar o lançamento financeiro.
                    type: "PARCELA",
                    source,

                    status:
                      "PENDENTE",

                    categoryId:
                      categoryId
                        ? Number(
                            categoryId
                          )
                        : null,

                    protocolId:
                      protocolId
                        ? Number(
                            protocolId
                          )
                        : null,

                    clientId:
                      clientId
                        ? Number(
                            clientId
                          )
                        : null,

                    catalogServiceId:
                      catalogServiceId
                        ? Number(
                            catalogServiceId
                          )
                        : null,

                    description:
                      String(
                        description
                      ).trim(),

                    /*
                     * VALOR INDIVIDUAL
                     * DA PARCELA.
                     */
                    amount:
                      plan.amount,
                    amountCents:
                      plan.amountCents,

                    dueDate:
                      plan.dueDate,

                    paidAt:
                      null,

                    competenceMonth:
                      financeCompetenceFromDate(
                        plan.dueDate
                      ),

                    clientName:
                      finalClientName,

                    notes:
                      notes ||
                      null,

                    installmentGroupId,

                    installmentNumber:
                      index + 1,

                    totalInstallments:
                      totalFutureInstallments,

                    createdById:
                      req.user?.id ||
                      null,

                    autoChargeEnabled:
                      plan.autoChargeEnabled,

                    emailNotificationEnabled:
                      plan.emailNotificationEnabled,

                    paymentProvider:
                      plan.autoChargeEnabled
                        ? "BANCO_DO_BRASIL"
                        : null,

                    chargeStatus:
                      plan.autoChargeEnabled
                        ? "PENDING"
                        : null,
                  },
                });

              result.push(
                installment
              );
            }

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id ||
                  null,

                userName:
                  req.user?.name ||
                  null,

                userEmail:
                  req.user?.email ||
                  null,

                userRole:
                  req.user?.role ||
                  null,

                action:
                  "CREATE_FINANCIAL_PAYMENT_PLAN",

                entity:
                  "FinancialTransaction",

                entityId:
                  installmentGroupId,

                description:
                  `Plano financeiro criado para ${String(
                    description
                  ).trim()}.`,

                metadata:
                  JSON.stringify({
                    totalAmount,
                    entryAmount:
                      finalEntryAmount,

                    installments:
                      normalizedInstallments.map(
                        (
                          item,
                          index
                        ) => ({
                          number:
                            index +
                            1,

                          amount:
                            item.amount,

                          dueDate:
                            item.dueDate,

                          autoChargeEnabled:
                            item.autoChargeEnabled,
                        })
                      ),
                  }),
              },
            });

            return result;
          }
        );

      return res
        .status(201)
        .json({
          mode:
            "PAYMENT_PLAN",

          installmentGroupId,

          totalAmountCents,
          entryAmountCents: finalEntryAmountCents,
          balanceAmountCents: totalAmountCents - finalEntryAmountCents,
          installmentsTotalCents: installmentsTotal,

          // LEGACY RESPONSE: integer reais, retained for compatibility only.
          totalAmount,

          entryAmount:
            finalEntryAmount,

          balanceAmount:
            totalAmount -
            finalEntryAmount,

          // LEGACY RESPONSE: this old field is already in cents.
          installmentsTotal,

          transactions:
            created,
        });
    } catch (error) {
      console.error(
        "Erro ao criar lançamento financeiro:",
        error
      );

      return res.status(500).json({
        message:
          error instanceof Error
            ? error.message
            : "Erro ao criar lançamento financeiro.",
      });
    }
  }
);


/*
 * ============================================================
 * FINANCEIRO V2
 * CONVERTER LANÇAMENTO SIMPLES EM PLANO DE RECEBIMENTO
 * ============================================================
 *
 * Esta operação é intencionalmente separada do PUT genérico.
 *
 * Regras:
 * - somente lançamento avulso;
 * - não pode possuir BillingCharge;
 * - não pode estar pago;
 * - não pode já pertencer a um grupo de parcelamento;
 * - reaproveita o lançamento original como entrada quando
 *   houver entrada;
 * - se não houver entrada, reaproveita o lançamento original
 *   como a primeira parcela;
 * - cria as demais parcelas atomicamente;
 * - nenhuma cobrança é emitida nesta rota. Apenas é preparada
 *   para o processador automático.
 */
app.post(
  "/finance/transactions/:id/convert-to-payment-plan",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const id =
        Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message:
            "ID do lançamento inválido.",
        });
      }

      const {
        type,
        source,
        categoryId,
        protocolId,
        clientId,
        catalogServiceId,
        description,
        amount,
        entryAmount,
        entryStatus,
        entryDueDate,
        entryPaidAt,
        entryAutoChargeEnabled,
        installments,
        clientName,
        notes,
      } = req.body || {};

      const current =
        await prisma.financialTransaction.findUnique({
          where: {
            id,
          },

          include: {
            billingCharge: {
              select: {
                id: true,
                contractId: true,
                status: true,
                paidAt: true,
              },
            },
          },
        });

      if (!current) {
        return res.status(404).json({
          message:
            "Lançamento financeiro não encontrado.",
        });
      }

      /*
       * Contratos possuem cronograma próprio.
       * O Financeiro não pode reescrevê-lo.
       */
      if (
        current.source === "CONTRATO" ||
        current.billingCharge?.contractId != null
      ) {
        return res.status(409).json({
          message:
            "Este lançamento pertence a uma obrigação contratual e não pode ser convertido pelo Financeiro.",
          code:
            "CONTRACTUAL_TRANSACTION_LOCKED",
        });
      }

      /*
       * Se já existe cobrança operacional, não alteramos
       * a composição financeira.
       */
      if (current.billingCharge) {
        return res.status(409).json({
          message:
            `Este lançamento possui a cobrança #${current.billingCharge.id}. Cancele ou remova primeiro a cobrança antes de alterar o parcelamento.`,
          code:
            "BILLING_TRANSACTION_LOCKED",
          billingChargeId:
            current.billingCharge.id,
        });
      }

      if (
        isFinancialTransactionConsolidated(current)
      ) {
        return res.status(409).json({
          message:
            "Um lançamento já pago não pode ser transformado em parcelamento.",
          code:
            "PAID_TRANSACTION_LOCKED",
        });
      }

      if (hasFinanceBankEvidence(current) || current.status === "CANCELADO" ||
          current.source === "COMISSAO_PARCEIRO") {
        return res.status(409).json({
          code: "FINANCIAL_TRANSACTION_CONVERSION_LOCKED",
          message: "Este lançamento possui cobrança bancária, está cancelado ou pertence ao fluxo de comissões e não pode ser convertido.",
        });
      }

      if (
        current.installmentGroupId
      ) {
        return res.status(409).json({
          message:
            "Este lançamento já pertence a um plano financeiro.",
          code:
            "PAYMENT_PLAN_ALREADY_EXISTS",
        });
      }

      if (
        !Array.isArray(installments) ||
        installments.length === 0
      ) {
        return res.status(400).json({
          message:
            "Informe ao menos uma parcela futura.",
        });
      }

      let normalizedMoneyPlan: ReturnType<typeof normalizeFinancialPlanMoney>;
      try {
        normalizedMoneyPlan = normalizeFinancialPlanMoney({
          total: amount,
          entry: entryAmount,
          installments: installments.map((item: any) => item?.amount),
        });
      } catch (moneyError) {
        return res.status(400).json({
          message:
            moneyError instanceof Error
              ? moneyError.message
              : "Plano financeiro inválido.",
        });
      }

      const totalAmountCents = normalizedMoneyPlan.totalAmountCents;
      const finalEntryAmountCents = normalizedMoneyPlan.entryAmountCents;
      const totalAmount = legacyReaisFromCents(
        totalAmountCents,
        "integer-reais"
      );
      const finalEntryAmount = legacyReaisFromCents(
        finalEntryAmountCents,
        "integer-reais"
      );

      const normalizedInstallments:
        Array<{
          amount: number;
          amountCents: number;
          dueDate: Date;
          autoChargeEnabled: boolean;
        }> = [];

      for (
        let index = 0;
        index < installments.length;
        index += 1
      ) {
        const raw =
          installments[index] || {};

        const installmentAmountCents =
          normalizedMoneyPlan.installmentAmountsCents[index];
        const installmentAmount = legacyReaisFromCents(
          installmentAmountCents,
          "integer-reais"
        );

        const installmentDueDate =
          normalizeNullableDate(
            raw.dueDate
          );

        if (
          !installmentDueDate
        ) {
          return res.status(400).json({
            message:
              `Informe o vencimento da parcela ${index + 1}.`,
          });
        }

        normalizedInstallments.push({
          amount:
            installmentAmount,

          amountCents:
            installmentAmountCents,

          dueDate:
            installmentDueDate,

          autoChargeEnabled:
            Boolean(
              raw.autoChargeEnabled
            ),
        });
      }

      const installmentsTotalCents = sumCents(
        normalizedInstallments.map((item) =>
          assertPrismaIntCents(item.amountCents)
        )
      );
      const installmentsTotal = legacyReaisFromCents(
        installmentsTotalCents,
        "integer-reais"
      );

      /*
       * Cobrança automática exige Client real.
       */
      const automaticChargeRequested =
        Boolean(
          entryAutoChargeEnabled
        ) ||
        normalizedInstallments.some(
          (item) =>
            item.autoChargeEnabled
        );

      const finalClientId =
        clientId !== undefined
          ? (
              clientId
                ? Number(clientId)
                : null
            )
          : current.clientId;

      if (
        automaticChargeRequested &&
        !finalClientId
      ) {
        return res.status(400).json({
          message:
            "Cobrança automática exige um cliente cadastrado e selecionado.",
        });
      }

      const installmentGroupId =
        [
          "FIN",
          Date.now(),
          crypto
            .randomBytes(4)
            .toString("hex")
            .toUpperCase(),
        ].join("-");

      const totalFutureInstallments =
        normalizedInstallments.length;

      const finalDescription =
        String(
          description ||
          current.description
        ).trim();

      const finalSource =
        source ||
        current.source;

      const finalType =
        type ||
        current.type;

      const result =
        await prisma.$transaction(
          async (tx) => {
            const latest = await tx.financialTransaction.findUnique({
              where: { id: current.id },
              include: { billingCharge: true, partnerCommission: true },
            });
            if (!latest || latest.updatedAt.getTime() !== current.updatedAt.getTime() ||
                isFinancialTransactionConsolidated(latest) || latest.billingCharge ||
                latest.partnerCommission || hasFinanceBankEvidence(latest) ||
                latest.installmentGroupId || latest.status === "CANCELADO" || latest.source === "CONTRATO") {
              throw Object.assign(new Error("O lançamento mudou ou está protegido. Atualize os dados antes de converter."),
                { code: "FINANCIAL_TRANSACTION_CONVERSION_LOCKED" });
            }
            const transactions = [];

            /*
             * ------------------------------------------------
             * COM ENTRADA:
             * lançamento original torna-se a entrada.
             * ------------------------------------------------
             */
            if (
              finalEntryAmountCents > 0
            ) {
              const finalEntryDueDate =
                normalizeNullableDate(
                  entryDueDate ||
                  current.dueDate
                );

              if (
                !finalEntryDueDate
              ) {
                throw new Error(
                  "Informe o vencimento da entrada."
                );
              }

              const finalEntryStatus =
                entryStatus ||
                "PENDENTE";

              if (
                finalEntryStatus ===
                "CANCELADO"
              ) {
                throw new Error(
                  "A entrada do novo plano não pode ser criada como cancelada."
                );
              }

              const finalEntryPaidAt =
                finalEntryStatus ===
                "PAGO"
                  ? normalizeNullableDate(
                      entryPaidAt
                    ) ||
                    new Date()
                  : null;

              const updatedEntry =
                await tx.financialTransaction.update({
                  where: {
                    id:
                      current.id,
                  },

                  data: {
                    type:
                      finalType,

                    source:
                      finalSource,

                    status:
                      finalEntryStatus,

                    categoryId:
                      categoryId !== undefined
                        ? (
                            categoryId
                              ? Number(categoryId)
                              : null
                          )
                        : current.categoryId,

                    protocolId:
                      protocolId !== undefined
                        ? (
                            protocolId
                              ? Number(protocolId)
                              : null
                          )
                        : current.protocolId,

                    clientId:
                      finalClientId,

                    catalogServiceId:
                      catalogServiceId !== undefined
                        ? (
                            catalogServiceId
                              ? Number(catalogServiceId)
                              : null
                          )
                        : current.catalogServiceId,

                    description:
                      finalDescription,

                    amount:
                      finalEntryAmount,

                    amountCents:
                      finalEntryAmountCents,

                    dueDate:
                      finalEntryDueDate,

                    paidAt:
                      finalEntryPaidAt,

                    competenceMonth:
                      financeCompetenceFromDate(
                        finalEntryDueDate
                      ),

                    clientName:
                      clientName !== undefined
                        ? clientName || null
                        : current.clientName,

                    notes:
                      notes !== undefined
                        ? notes || null
                        : current.notes,

                    installmentGroupId,

                    installmentNumber:
                      0,

                    totalInstallments:
                      totalFutureInstallments,

                    autoChargeEnabled:
                      finalEntryStatus !==
                        "PAGO" &&
                      Boolean(
                        entryAutoChargeEnabled
                      ),

                    paymentProvider:
                      finalEntryStatus !==
                        "PAGO" &&
                      entryAutoChargeEnabled
                        ? "BANCO_DO_BRASIL"
                        : null,

                    providerChargeId:
                      null,

                    providerTxId:
                      null,

                    chargeStatus:
                      finalEntryStatus !==
                        "PAGO" &&
                      entryAutoChargeEnabled
                        ? "PENDING"
                        : null,

                    chargeCreatedAt:
                      null,

                    chargeExpiresAt:
                      null,
                  },
                });

              transactions.push(
                updatedEntry
              );

              /*
               * Todas as parcelas futuras são novas.
               */
              for (
                let index = 0;
                index <
                normalizedInstallments.length;
                index += 1
              ) {
                const plan =
                  normalizedInstallments[index];

                const installment =
                  await tx.financialTransaction.create({
                    data: {
                      type:
                        "PARCELA",

                      source:
                        finalSource,

                      status:
                        "PENDENTE",

                      categoryId:
                        categoryId !== undefined
                          ? (
                              categoryId
                                ? Number(categoryId)
                                : null
                            )
                          : current.categoryId,

                      protocolId:
                        protocolId !== undefined
                          ? (
                              protocolId
                                ? Number(protocolId)
                                : null
                            )
                          : current.protocolId,

                      clientId:
                        finalClientId,

                      catalogServiceId:
                        catalogServiceId !== undefined
                          ? (
                              catalogServiceId
                                ? Number(catalogServiceId)
                                : null
                            )
                          : current.catalogServiceId,

                      description:
                        finalDescription,

                      amount:
                        plan.amount,

                      amountCents:
                        plan.amountCents,

                      dueDate:
                        plan.dueDate,

                      paidAt:
                        null,

                      competenceMonth:
                        financeCompetenceFromDate(
                          plan.dueDate
                        ),

                      clientName:
                        clientName !== undefined
                          ? clientName || null
                          : current.clientName,

                      notes:
                        notes !== undefined
                          ? notes || null
                          : current.notes,

                      installmentGroupId,

                      installmentNumber:
                        index + 1,

                      totalInstallments:
                        totalFutureInstallments,

                      createdById:
                        req.user?.id ||
                        current.createdById ||
                        null,

                      autoChargeEnabled:
                        plan.autoChargeEnabled,

                      paymentProvider:
                        plan.autoChargeEnabled
                          ? "BANCO_DO_BRASIL"
                          : null,

                      chargeStatus:
                        plan.autoChargeEnabled
                          ? "PENDING"
                          : null,
                    },
                  });

                transactions.push(
                  installment
                );
              }
            } else {
              /*
               * ------------------------------------------------
               * SEM ENTRADA:
               * lançamento original torna-se a parcela 1.
               * ------------------------------------------------
               */
              const firstPlan =
                normalizedInstallments[0];

              const updatedFirstInstallment =
                await tx.financialTransaction.update({
                  where: {
                    id:
                      current.id,
                  },

                  data: {
                    type:
                      "PARCELA",

                    source:
                      finalSource,

                    status:
                      "PENDENTE",

                    categoryId:
                      categoryId !== undefined
                        ? (
                            categoryId
                              ? Number(categoryId)
                              : null
                          )
                        : current.categoryId,

                    protocolId:
                      protocolId !== undefined
                        ? (
                            protocolId
                              ? Number(protocolId)
                              : null
                          )
                        : current.protocolId,

                    clientId:
                      finalClientId,

                    catalogServiceId:
                      catalogServiceId !== undefined
                        ? (
                            catalogServiceId
                              ? Number(catalogServiceId)
                              : null
                          )
                        : current.catalogServiceId,

                    description:
                      finalDescription,

                    amount:
                      firstPlan.amount,

                    amountCents:
                      firstPlan.amountCents,

                    dueDate:
                      firstPlan.dueDate,

                    paidAt:
                      null,

                    competenceMonth:
                      financeCompetenceFromDate(
                        firstPlan.dueDate
                      ),

                    clientName:
                      clientName !== undefined
                        ? clientName || null
                        : current.clientName,

                    notes:
                      notes !== undefined
                        ? notes || null
                        : current.notes,

                    installmentGroupId,

                    installmentNumber:
                      1,

                    totalInstallments:
                      totalFutureInstallments,

                    autoChargeEnabled:
                      firstPlan.autoChargeEnabled,

                    paymentProvider:
                      firstPlan.autoChargeEnabled
                        ? "BANCO_DO_BRASIL"
                        : null,

                    providerChargeId:
                      null,

                    providerTxId:
                      null,

                    chargeStatus:
                      firstPlan.autoChargeEnabled
                        ? "PENDING"
                        : null,

                    chargeCreatedAt:
                      null,

                    chargeExpiresAt:
                      null,
                  },
                });

              transactions.push(
                updatedFirstInstallment
              );

              for (
                let index = 1;
                index <
                normalizedInstallments.length;
                index += 1
              ) {
                const plan =
                  normalizedInstallments[index];

                const installment =
                  await tx.financialTransaction.create({
                    data: {
                      type:
                        "PARCELA",

                      source:
                        finalSource,

                      status:
                        "PENDENTE",

                      categoryId:
                        categoryId !== undefined
                          ? (
                              categoryId
                                ? Number(categoryId)
                                : null
                            )
                          : current.categoryId,

                      protocolId:
                        protocolId !== undefined
                          ? (
                              protocolId
                                ? Number(protocolId)
                                : null
                            )
                          : current.protocolId,

                      clientId:
                        finalClientId,

                      catalogServiceId:
                        catalogServiceId !== undefined
                          ? (
                              catalogServiceId
                                ? Number(catalogServiceId)
                                : null
                            )
                          : current.catalogServiceId,

                      description:
                        finalDescription,

                      amount:
                        plan.amount,

                      amountCents:
                        plan.amountCents,

                      dueDate:
                        plan.dueDate,

                      paidAt:
                        null,

                      competenceMonth:
                        financeCompetenceFromDate(
                          plan.dueDate
                        ),

                      clientName:
                        clientName !== undefined
                          ? clientName || null
                          : current.clientName,

                      notes:
                        notes !== undefined
                          ? notes || null
                          : current.notes,

                      installmentGroupId,

                      installmentNumber:
                        index + 1,

                      totalInstallments:
                        totalFutureInstallments,

                      createdById:
                        req.user?.id ||
                        current.createdById ||
                        null,

                      autoChargeEnabled:
                        plan.autoChargeEnabled,

                      paymentProvider:
                        plan.autoChargeEnabled
                          ? "BANCO_DO_BRASIL"
                          : null,

                      chargeStatus:
                        plan.autoChargeEnabled
                          ? "PENDING"
                          : null,
                    },
                  });

                transactions.push(
                  installment
                );
              }
            }

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id ||
                  null,

                userName:
                  req.user?.name ||
                  null,

                userEmail:
                  req.user?.email ||
                  null,

                userRole:
                  req.user?.role ||
                  null,

                action:
                  "CONVERT_FINANCIAL_TRANSACTION_TO_PAYMENT_PLAN",

                entity:
                  "FinancialTransaction",

                entityId:
                  String(
                    current.id
                  ),

                description:
                  `Lançamento financeiro ${current.id} convertido em plano de recebimento.`,

                metadata:
                  JSON.stringify({
                    originalTransactionId:
                      current.id,

                    installmentGroupId,

                    totalAmount,
                    totalAmountCents,

                    entryAmount:
                      finalEntryAmount,
                    entryAmountCents:
                      finalEntryAmountCents,

                    installments:
                      normalizedInstallments.map(
                        (item, index) => ({
                          number:
                            index + 1,

                          amount:
                            item.amount,
                          amountCents:
                            item.amountCents,

                          dueDate:
                            item.dueDate,

                          autoChargeEnabled:
                            item.autoChargeEnabled,
                        })
                      ),
                  }),
              },
            });

            return transactions;
          }
        );

      return res.status(200).json({
        mode:
          "PAYMENT_PLAN_CONVERSION",

        originalTransactionId:
          current.id,

        installmentGroupId,

        totalAmount,
        totalAmountCents,

        entryAmount:
          finalEntryAmount,
        entryAmountCents:
          finalEntryAmountCents,

        installmentsTotal,
        installmentsTotalCents,

        transactions:
          result,
      });
    } catch (error) {
      if ((error as any)?.code === "FINANCIAL_TRANSACTION_CONVERSION_LOCKED") {
        return res.status(409).json({ code: (error as any).code, message: (error as Error).message });
      }
      console.error(
        "Erro ao converter lançamento em plano financeiro:",
        error
      );

      return res.status(500).json({
        message:
          error instanceof Error
            ? error.message
            : "Erro ao converter lançamento em plano financeiro.",
      });
    }
  }
);



/*
 * ==========================================================
 * FINANCEIRO V2 — RECUPERAR PLANO FINANCEIRO COMPLETO
 * ==========================================================
 *
 * Não utiliza filtro de competência/mês.
 *
 * A partir de qualquer lançamento pertencente a um
 * installmentGroupId, recupera diretamente do banco:
 *
 * installmentNumber = 0   -> entrada
 * installmentNumber = 1..N -> parcelas futuras
 */
app.get(
  "/finance/transactions/:id/payment-plan",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR", "SECRETARIA"]),
  async (req: any, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID do lançamento inválido.",
        });
      }

      const current =
        await prisma.financialTransaction.findUnique({
          where: {
            id,
          },
          include: {
            category: true,

            protocol: {
              include: {
                client: true,
                serviceType: true,
              },
            },

            catalogService: true,

            billingCharge: {
              select: {
                id: true,
                contractId: true,
                chargeType: true,
                status: true,
                paidAt: true,
                amount: true,
                amountCents: true,
                paidAmountCents: true,
                dueDate: true,
                installmentNumber: true,
                totalInstallments: true,
              },
            },
          },
        });

      if (!current) {
        return res.status(404).json({
          message: "Lançamento financeiro não encontrado.",
        });
      }

      /*
       * Lançamento simples:
       * devolvemos a própria transação dentro do mesmo
       * formato utilizado pelos planos.
       */
      if (!current.installmentGroupId) {
        return res.json({
          installmentGroupId: null,
          totalAmountCents: confirmedHistoricalAmountCents(
            current,
            "Lançamento financeiro"
          ),
          entryAmountCents: current.installmentNumber === 0
            ? confirmedHistoricalAmountCents(current, "Entrada financeira")
            : 0,
          installmentAmountsCents: current.installmentNumber === 0
            ? []
            : [confirmedHistoricalAmountCents(current, "Parcela financeira")],
          transactions: [current],
        });
      }

      /*
       * IMPORTANTE:
       * esta consulta NÃO possui filtro por mês.
       *
       * Assim uma entrada de setembro consegue recuperar
       * parcelas de outubro, novembro, dezembro etc.
       */
      const transactions =
        await prisma.financialTransaction.findMany({
          where: {
            installmentGroupId:
              current.installmentGroupId,
          },

          include: {
            category: true,

            protocol: {
              include: {
                client: true,
                serviceType: true,
              },
            },

            catalogService: true,

            billingCharge: {
              select: {
                id: true,
                contractId: true,
                chargeType: true,
                status: true,
                paidAt: true,
                amount: true,
                amountCents: true,
                paidAmountCents: true,
                dueDate: true,
                installmentNumber: true,
                totalInstallments: true,
              },
            },
          },

          orderBy: [
            {
              installmentNumber: "asc",
            },
            {
              id: "asc",
            },
          ],
        });

      const entry = transactions.find((item) => item.installmentNumber === 0);
      const installments = transactions.filter(
        (item) => item.installmentNumber !== null && item.installmentNumber > 0
      );
      const totalAmountCents = sumOperationalMoney(transactions, {
        legacyClassification: "LEGACY_CONFIRMED",
        label: "Componente do plano financeiro",
      });

      return res.json({
        installmentGroupId:
          current.installmentGroupId,
        totalAmountCents,
        entryAmountCents: entry
          ? confirmedHistoricalAmountCents(entry, "Entrada financeira")
          : 0,
        installmentAmountsCents: installments.map((item) =>
          confirmedHistoricalAmountCents(item, "Parcela financeira")
        ),
        transactions,
      });
    } catch (error) {
      console.error(
        "Erro ao recuperar plano financeiro:",
        error
      );

      return res.status(500).json({
        message:
          error instanceof Error
            ? error.message
            : "Erro ao recuperar plano financeiro.",
      });
    }
  }
);


// Proteções emergenciais compartilhadas. Leitura, mutação e auditoria
// permanecem na mesma transação local; nenhuma chamada bancária ocorre aqui.
function financeMutationHandler(operation: "UPDATE" | "PAY" | "CANCEL" | "DELETE") {
  return async (req: any, res: any) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ message: "ID do lançamento inválido." });
    }

    try {
      const outcome = await prisma.$transaction(async (tx) => {
        const current = await tx.financialTransaction.findUnique({
          where: { id },
          include: { billingCharge: true, partnerCommission: true, category: true,
            protocol: { include: { client: true, serviceType: true } } },
        });
        const conflict = (code: string, message: string) => ({
          status: 409, body: { code, message },
        });
        if (!current) {
          return { status: 404, body: { message: "Lançamento financeiro não encontrado." } };
        }

        const consolidated = isFinancialTransactionConsolidated(current);
        const body = req.body || {};
        const notesOnly = Object.keys(body).every((key) => key === "notes");
        const updatedAmountCents =
          operation === "UPDATE" && body.amount !== undefined
            ? reaisInputToCents(body.amount, "Valor da transação")
            : undefined;

        if (operation === "PAY" && current.status === "CANCELADO") {
          return conflict("FINANCIAL_TRANSACTION_CANCELLED",
            "Um lançamento cancelado não pode receber baixa administrativa.");
        }


        if (
          operation === "CANCEL" &&
          current.status === "CANCELADO"
        ) {
          return {
            status: 200,
            body: current,
          };
        }

        if (
          operation === "CANCEL" &&
          current.status !== "PENDENTE"
        ) {
          return conflict(
            "FINANCIAL_TRANSACTION_CANCEL_NOT_ALLOWED",
            "Somente lançamentos pendentes podem ser cancelados."
          );
        }

        if (
          current.status === "CANCELADO" &&
          operation === "UPDATE" &&
          !notesOnly
        ) {
          return conflict(
            "FINANCIAL_TRANSACTION_CANCELLED",
            "Lançamentos cancelados são históricos e não podem ter seus dados financeiros alterados."
          );
        }

        if (
          current.status === "CANCELADO" &&
          operation === "DELETE"
        ) {
          return conflict(
            "FINANCIAL_TRANSACTION_CANCELLED",
            "Lançamentos cancelados permanecem no histórico financeiro."
          );
        }

        /*
         * Baixa administrativa nunca pode liquidar uma obrigação
         * que já entrou no fluxo bancário.
         *
         * Cobranças Banco do Brasil devem ser liquidadas somente
         * pela conciliação/webhook correspondente, preservando a
         * origem bancária do pagamento.
         */
        /*
         * Exceção: Pix cancelado e removido no BB (cliente pagou por
         * fora). Sem cobrança viva, a baixa administrativa é permitida.
         */
        const bankChargeRemoved =
          current.billingCharge?.status === "CANCELADA" &&
          !current.billingCharge?.paidAt &&
          String(current.chargeStatus || "").toUpperCase() ===
            "REMOVIDA_PELO_USUARIO_RECEBEDOR";

        if (
          operation === "PAY" &&
          !bankChargeRemoved &&
          (
            current.billingCharge ||
            hasFinanceBankEvidence(current)
          )
        ) {
          return conflict(
            "FINANCIAL_TRANSACTION_BANK_PAYMENT_REQUIRED",
            "Este lançamento possui cobrança bancária. A confirmação do pagamento deve ocorrer pela conciliação bancária."
          );
        }
        if (
          consolidated &&
          operation !== "PAY" &&
          (
            operation === "DELETE" ||
            operation === "CANCEL" ||
            !notesOnly
          )
        ) {
          return conflict("FINANCIAL_TRANSACTION_CONSOLIDATED",
            "Este lançamento possui pagamento consolidado. Os dados financeiros são protegidos; somente observações podem ser atualizadas.");
        }
        if (current.installmentGroupId && operation !== "PAY") {
          return conflict("FINANCIAL_PAYMENT_PLAN_LOCKED",
            "Este lançamento pertence a um plano. Alterações da composição deverão ocorrer pelo fluxo de reprogramação financeira, que será disponibilizado posteriormente.");
        }
        if (current.billingCharge && (operation !== "UPDATE" || !notesOnly) &&
            !(operation === "PAY" && bankChargeRemoved)) {
          return conflict("BILLING_TRANSACTION_LOCKED",
            "Este lançamento possui cobrança vinculada. Utilize o fluxo de Cobranças para preservar a conciliação financeira.");
        }
        if ((current.source === "CONTRATO" || current.source === "COMISSAO_PARCEIRO" || current.partnerCommission) &&
            (operation !== "UPDATE" || !notesOnly)) {
          return conflict("FINANCIAL_TRANSACTION_ORIGIN_LOCKED",
            "Este lançamento é protegido pelo fluxo de origem do contrato ou da comissão.");
        }
        if (operation === "PAY" && consolidated) {
          if (current.status !== "PAGO") {
            return conflict("FINANCIAL_TRANSACTION_CONSOLIDATED",
              "Existem evidências de pagamento com status divergente. Concilie o lançamento antes de realizar outra baixa.");
          }
          // Repetir a baixa não altera datas nem gera outro evento de auditoria.
          return { status: 200, body: current };
        }
        if (hasFinanceBankEvidence(current) && (operation !== "UPDATE" || !notesOnly) &&
            !(operation === "PAY" && bankChargeRemoved)) {
          return conflict("FINANCIAL_TRANSACTION_BANK_LOCKED",
            "Existem dados de cobrança bancária. Concilie a cobrança antes de alterar este lançamento.");
        }

        if (operation === "UPDATE") {
          if (["installmentGroupId", "installmentNumber", "totalInstallments"]
              .some((key) => Object.prototype.hasOwnProperty.call(body, key))) {
            return conflict("FINANCIAL_PAYMENT_PLAN_LOCKED",
              "A composição de parcelamento não pode ser alterada pelo salvamento individual.");
          }
          if (body.status === "PAGO" || body.paidAt != null) {
            return conflict("FINANCIAL_PAYMENT_FLOW_REQUIRED",
              "Confirme o pagamento pela ação Pagar para preservar a data e o histórico da baixa.");
          }
          if (body.status !== undefined && body.status !== current.status) {
            return conflict("FINANCIAL_TRANSACTION_STATUS_LOCKED",
              "A alteração administrativa de status está bloqueada nesta etapa. Utilize Pagar para confirmar um pagamento pendente.");
          }
        }

        const transaction = operation === "DELETE"
          ? await tx.financialTransaction.delete({ where: { id } })
          : await tx.financialTransaction.update({
              where: { id },
              data:
                operation === "PAY"
                  ? {
                      status: "PAGO",
                      paidAt: new Date(),
                    }
                  : operation === "CANCEL"
                    ? {
                        status: "CANCELADO",
                        paidAt: null,
                        autoChargeEnabled: false,
                      }
                    : {
                type: body.type,
                source: body.source,
                status: body.status,
                categoryId: financeRelationUpdate(body.categoryId),
                protocolId: financeRelationUpdate(body.protocolId),
                clientId: financeRelationUpdate(body.clientId),
                catalogServiceId: financeRelationUpdate(body.catalogServiceId),
                description: body.description,
                amount:
                  updatedAmountCents === undefined
                    ? undefined
                    : legacyReaisFromCents(updatedAmountCents, "integer-reais"),
                amountCents: updatedAmountCents,
                dueDate: body.dueDate === undefined ? undefined : normalizeNullableDate(body.dueDate),
                paidAt: body.paidAt === undefined ? undefined : normalizeNullableDate(body.paidAt),
                competenceMonth: body.competenceMonth === undefined
                  ? (body.dueDate ? getCompetenceMonthFromDate(normalizeNullableDate(body.dueDate)) : undefined)
                  : body.competenceMonth,
                clientName: body.clientName,
                notes: body.notes,
              },
              include: { category: true, protocol: { include: { client: true, serviceType: true } } },
            });
        await tx.auditLog.create({ data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          ipAddress: req.ip,
          action: `${operation}_FINANCIAL_TRANSACTION`,
          entity: "FinancialTransaction",
          entityId: String(id),
          description: `${operation}: ${current.description}.`,
          metadata: JSON.stringify({ before: current, after: operation === "DELETE" ? null : transaction }),
        } });
        return { status: operation === "DELETE" ? 204 : 200, body: transaction };
      });
      if (outcome.status === 204) return res.status(204).send();
      return res.status(outcome.status).json(outcome.body);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) {
        return res.status(400).json({ message: error.message });
      }
      console.error("Erro na operação financeira protegida:", error);
      return res.status(500).json({ message: "Não foi possível concluir a operação financeira. Atualize os dados antes de tentar novamente." });
    }
  };
}


/*
 * ==========================================================
 * FINANCEIRO — PREFERÊNCIA INDIVIDUAL DE COMUNICAÇÃO
 * ==========================================================
 *
 * Esta rota não altera valor, vencimento, status, pagamento
 * ou composição do plano financeiro.
 *
 * Pode ser utilizada em lançamento simples, entrada ou
 * parcela futura, inclusive quando pertence a um plano.
 */

/*
 * ==========================================================
 * FINANCEIRO — REPROGRAMAÇÃO INDIVIDUAL DE VENCIMENTO
 * ==========================================================
 *
 * Não recompõe o plano e não altera valor.
 * Atua somente sobre a obrigação financeira selecionada.
 */
app.patch(
  "/finance/transactions/:id/reprogram-due-date",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR", "SECRETARIA"]),
  async (req: any, res: any) => {
    const id =
      Number(req.params.id);

    if (
      !Number.isInteger(id) ||
      id <= 0
    ) {
      return res.status(400).json({
        message:
          "ID do lançamento inválido.",
      });
    }

    const newDueDateRaw =
      String(
        req.body?.newDueDate ||
        ""
      ).trim();

    const justification =
      String(
        req.body?.justification ||
        ""
      ).trim();

    if (!newDueDateRaw) {
      return res.status(400).json({
        message:
          "Informe o novo vencimento.",
      });
    }

    if (!justification) {
      return res.status(400).json({
        message:
          "Informe a justificativa da reprogramação.",
      });
    }

    let newDueDate: Date;

    try {
      const parsed =
        normalizeNullableDate(
          newDueDateRaw
        );

      if (!parsed) {
        throw new Error(
          "Data inválida."
        );
      }

      newDueDate = parsed;
    } catch {
      return res.status(400).json({
        message:
          "Novo vencimento inválido.",
      });
    }

    /*
     * Vencimento é data civil.
     *
     * Para correção administrativa permitimos tanto
     * postergação quanto antecipação, desde que a nova
     * data não esteja vencida no momento da alteração.
     */
    const todayKey =
      new Intl.DateTimeFormat(
        "en-CA",
        {
          timeZone: "America/Belem",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }
      ).format(new Date());

    const newDateOnly =
      financeDateOnly(
        newDueDate
      );

    if (
      !newDateOnly ||
      newDateOnly < todayKey
    ) {
      return res.status(400).json({
        message:
          "O novo vencimento não pode estar no passado.",
      });
    }

    const current =
      await prisma.financialTransaction.findUnique({
        where: {
          id,
        },

        include: {
          billingCharge:
            true,

          partnerCommission:
            true,
        },
      });

    if (!current) {
      return res.status(404).json({
        message:
          "Lançamento financeiro não encontrado.",
      });
    }

    if (
      req.user?.role === "SECRETARIA" &&
      current.source === "SALARIO"
    ) {
      return res.status(403).json({
        message:
          "Lançamentos de salário são feitos pelos gestores.",
      });
    }

    if (
      current.status !==
      "PENDENTE"
    ) {
      return res.status(409).json({
        message:
          "Esta obrigação já possui pagamento consolidado. Utilize o fluxo de edição do pagamento.",
      });
    }

    if (
      isFinancialTransactionConsolidated(
        current
      )
    ) {
      return res.status(409).json({
        message:
          "Esta obrigação possui pagamento consolidado. Utilize o fluxo de edição do pagamento.",
      });
    }

    if (
      current.partnerCommission
    ) {
      return res.status(409).json({
        message:
          "Lançamentos vinculados a comissão devem seguir o fluxo de origem.",
      });
    }

    const previousDueDate =
      current.dueDate;

    const previousDateOnly =
      previousDueDate
        ? financeDateOnly(
            previousDueDate
          )
        : null;

    /*
     * Idempotência:
     * mesma data não gera PATCH bancário,
     * alteração local ou auditoria duplicada.
     */
    if (
      previousDateOnly ===
      newDateOnly
    ) {
      return res.json(
        current
      );
    }

    const charge =
      current.billingCharge ||
      null;

      /*
       * BillingCharge CANCELADA mantém TXID/externalId
       * somente como evidência histórica.
       *
       * Não existe mais CobV ativa no BB para sincronizar.
       * A reprogramação será somente local e a próxima
       * revisão R01/R02 nascerá com o novo vencimento.
       */
      const isCancelledBillingCharge =
        charge?.status === "CANCELADA";

      const hasBankEmission =
        !isCancelledBillingCharge &&
        (
          Boolean(
            charge &&
            (
              charge.status === "EMITIDA" ||
              charge.status === "ENVIADA" ||
              charge.status === "VENCIDA" ||
              charge.txid ||
              charge.externalId
            )
          ) ||
          hasFinanceBankEvidence(
            current
          )
        );

    if (
      hasBankEmission &&
      !charge
    ) {
      return res.status(409).json({
        message:
          "O lançamento possui evidência bancária, mas a cobrança vinculada não foi localizada. A alteração foi bloqueada para evitar divergência.",
        code:
          "FINANCE_BILLING_CHARGE_REQUIRED",
      });
    }

    if (
      hasBankEmission &&
      charge?.provider !==
        "BANCO_DO_BRASIL"
    ) {
      return res.status(409).json({
        message:
          "A cobrança pertence a um provedor que não suporta reprogramação automática neste fluxo.",
        code:
          "FINANCE_BILLING_PROVIDER_UNSUPPORTED",
        billingChargeId:
          charge?.id || null,
        provider:
          charge?.provider || null,
      });
    }

    if (
      hasBankEmission &&
      !charge?.txid
    ) {
      return res.status(409).json({
        message:
          "A cobrança possui evidência bancária, mas não possui TXID registrado. A alteração foi bloqueada para evitar divergência com o banco.",
        code:
          "FINANCE_BILLING_TXID_REQUIRED",
        billingChargeId:
          charge?.id || null,
      });
    }

    if (
      charge?.status === "PAGA" ||
      charge?.paidAt
    ) {
      return res.status(409).json({
        message:
          "A cobrança já está paga. Utilize o fluxo de edição do pagamento.",
        code:
          "FINANCE_PAYMENT_ALREADY_PAID",
        billingChargeId:
          charge.id,
      });
    }

    /*
     * =====================================================
     * BANCO DO BRASIL
     * =====================================================
     *
     * Cobrança já emitida:
     * 1. altera a mesma /cobv/{txid};
     * 2. preserva TXID;
     * 3. consulta novamente;
     * 4. somente depois altera o banco local.
     */
    let bbDueDateUpdateResult: any =
      null;

    let bbDueDateConfirmation: any =
      null;

    if (
      hasBankEmission &&
      charge?.txid
    ) {
      try {
        bbDueDateUpdateResult =
          await updateBbPixDueChargeDueDate({
            txid:
              charge.txid,

            dueDate:
              newDueDate,
          });

        bbDueDateConfirmation =
          await getBbPixDueCharge(
            charge.txid
          );

        const confirmedDueDate =
          String(
            bbDueDateConfirmation
              ?.calendario
              ?.dataDeVencimento ||
            ""
          ).slice(0, 10);

        if (
          confirmedDueDate !==
          newDateOnly
        ) {
          throw new Error(
            `O Banco do Brasil não confirmou o novo vencimento. Esperado: ${newDateOnly}; retornado: ${confirmedDueDate || "não informado"}.`
          );
        }
      } catch (bbError: any) {
        console.error(
          "Erro ao reprogramar cobrança financeira /cobv no Banco do Brasil:",
          {
            financialTransactionId:
              id,

            billingChargeId:
              charge?.id || null,

            txid:
              charge?.txid || null,

            previousDueDate:
              previousDateOnly,

            newDueDate:
              newDateOnly,

            message:
              bbError?.message,

            status:
              bbError?.response?.status,

            data:
              bbError?.response?.data,
          }
        );

        return res.status(502).json({
          message:
            "O Banco do Brasil não confirmou a alteração do vencimento. Nenhuma alteração local foi realizada.",

          code:
            "BB_FINANCE_DUE_DATE_REPROGRAM_FAILED",

          billingChargeId:
            charge?.id || null,

          bbStatus:
            bbError?.response?.status ||
            null,
        });
      }
    }

    /*
     * =====================================================
     * BANCO LOCAL
     * =====================================================
     */
    try {
      const transaction =
        await prisma.$transaction(
          async (tx) => {
            if (charge) {
              await tx.billingCharge.update({
                where: {
                  id:
                    charge.id,
                },

                data: {
                  dueDate:
                    newDueDate,

                  ...(charge.status ===
                  "VENCIDA"
                    ? {
                        status:
                          charge.sentToClientAt
                            ? "ENVIADA"
                            : "EMITIDA",
                      }
                    : {}),
                },
              });
            }

            const updated =
              await tx.financialTransaction.update({
                where: {
                  id,
                },

                data: {
                  dueDate:
                    newDueDate,

                  competenceMonth:
                    financeCompetenceFromDate(
                      newDueDate
                    ),

                  // Novo vencimento recomeça o ciclo de avisos.
                  lastNotificationAt:
                    null,

                  overdueNotificationCount:
                    0,
                },

                include: {
                  billingCharge:
                    true,
                },
              });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id ||
                  null,

                userName:
                  req.user?.name ||
                  null,

                userEmail:
                  req.user?.email ||
                  null,

                userRole:
                  req.user?.role ||
                  null,

                action:
                  "REPROGRAM_FINANCIAL_TRANSACTION_DUE_DATE",

                entity:
                  "FinancialTransaction",

                entityId:
                  String(id),

                description:
                  `Vencimento do lançamento financeiro ${id} reprogramado de ${previousDateOnly || "sem vencimento"} para ${newDateOnly}.`,

                metadata:
                  JSON.stringify({
                    previousDueDate:
                      previousDateOnly,

                    newDueDate:
                      newDateOnly,

                    justification,

                    installmentGroupId:
                      current.installmentGroupId,

                    installmentNumber:
                      current.installmentNumber,

                    billingChargeId:
                      charge?.id ||
                      null,

                    provider:
                      charge?.provider ||
                      null,

                    txid:
                      charge?.txid ||
                      null,

                    bankSynchronized:
                      Boolean(
                        hasBankEmission &&
                        charge?.txid
                      ),

                    bbUpdateConfirmed:
                      Boolean(
                        bbDueDateConfirmation
                      ),
                  }),

                ipAddress:
                  req.ip,
              },
            });

            return updated;
          }
        );

      return res.json(
        transaction
      );
    } catch (localError: any) {
      /*
       * O BB já pode ter sido alterado.
       * Se o commit local falhar, tentamos restaurar
       * o vencimento anterior na mesma /cobv.
       */
      if (
        hasBankEmission &&
        charge?.txid &&
        previousDueDate
      ) {
        try {
          await updateBbPixDueChargeDueDate({
            txid:
              charge.txid,

            dueDate:
              previousDueDate,
          });

          console.warn(
            "Reprogramação financeira local falhou; vencimento restaurado no Banco do Brasil.",
            {
              financialTransactionId:
                id,

              billingChargeId:
                charge.id,

              txid:
                charge.txid,

              restoredDueDate:
                previousDateOnly,
            }
          );
        } catch (rollbackError: any) {
          console.error(
            "ERRO CRÍTICO: falha local e também falha ao restaurar o vencimento financeiro no Banco do Brasil.",
            {
              financialTransactionId:
                id,

              billingChargeId:
                charge.id,

              txid:
                charge.txid,

              intendedRollbackDueDate:
                previousDateOnly,

              rollbackMessage:
                rollbackError?.message,

              rollbackStatus:
                rollbackError
                  ?.response
                  ?.status,
            }
          );
        }
      }

      console.error(
        "Erro ao persistir reprogramação financeira:",
        localError
      );

      return res.status(500).json({
        message:
          "Não foi possível concluir a reprogramação no banco local.",
        code:
          "FINANCE_DUE_DATE_LOCAL_UPDATE_FAILED",
      });
    }
  }
);


app.post(
  "/finance/transactions/:id/resend-receipt",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res: any) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        message: "ID do lançamento inválido.",
      });
    }

    const transaction =
      await prisma.financialTransaction.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          paymentProvider: true,
          billingCharge: {
            select: { status: true },
          },
        },
      });

    if (!transaction) {
      return res.status(404).json({
        message: "Lançamento não encontrado.",
      });
    }

    if (
      transaction.status !== "PAGO" ||
      transaction.billingCharge?.status !== "PAGA"
    ) {
      return res.status(400).json({
        message:
          "Só é possível reenviar o recibo de cobranças pagas.",
      });
    }

    const result =
      await sendFinancePaymentConfirmationEmail(
        id,
        transaction.paymentProvider === "BANCO_DO_BRASIL"
          ? "BANCO_DO_BRASIL"
          : "MANUAL",
        { resend: true, requestedBy: req.user }
      );

    if (result.status === "SENT") {
      return res.json({
        message: "Recibo reenviado para o e-mail do cliente.",
      });
    }

    return res.status(400).json({
      message:
        (result as any).reason ||
        (result as any).message ||
        "Não foi possível reenviar o recibo.",
    });
  }
);

app.patch(
  "/finance/transactions/:id/notification-preferences",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res: any) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        message:
          "ID do lançamento inválido.",
      });
    }

    const body =
      req.body || {};

    if (
      typeof body.emailNotificationEnabled !==
      "boolean"
    ) {
      return res.status(400).json({
        message:
          "Informe se o envio de e-mail deve estar habilitado.",
      });
    }

    try {
      const outcome =
        await prisma.$transaction(
          async (tx) => {
            const current =
              await tx.financialTransaction.findUnique({
                where: {
                  id,
                },
              });

            if (!current) {
              return {
                status: 404,
                body: {
                  message:
                    "Lançamento financeiro não encontrado.",
                },
              };
            }

            const previousEmailNotificationEnabled =
              current.emailNotificationEnabled;

            /*
             * Operação idempotente.
             * Repetir a mesma preferência não cria
             * eventos de auditoria duplicados.
             */
            if (
              previousEmailNotificationEnabled ===
              body.emailNotificationEnabled
            ) {
              return {
                status: 200,
                body: current,
              };
            }

            const transaction =
              await tx.financialTransaction.update({
                where: {
                  id,
                },

                data: {
                  emailNotificationEnabled:
                    body.emailNotificationEnabled,
                },
              });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id ||
                  null,

                userName:
                  req.user?.name ||
                  null,

                userEmail:
                  req.user?.email ||
                  null,

                userRole:
                  req.user?.role ||
                  null,

                action:
                  "UPDATE_FINANCIAL_NOTIFICATION_PREFERENCES",

                entity:
                  "FinancialTransaction",

                entityId:
                  String(id),

                description:
                  body.emailNotificationEnabled
                    ? `Envio automático de e-mail ativado para o lançamento financeiro ${id}.`
                    : `Envio automático de e-mail desativado para o lançamento financeiro ${id}.`,

                metadata:
                  JSON.stringify({
                    previous: {
                      emailNotificationEnabled:
                        previousEmailNotificationEnabled,
                    },

                    current: {
                      emailNotificationEnabled:
                        body.emailNotificationEnabled,
                    },

                    installmentGroupId:
                      current.installmentGroupId,

                    installmentNumber:
                      current.installmentNumber,
                  }),

                ipAddress:
                  req.ip,
              },
            });

            return {
              status: 200,
              body: transaction,
            };
          }
        );

      return res
        .status(outcome.status)
        .json(outcome.body);
    } catch (error) {
      console.error(
        "Erro ao atualizar preferência de comunicação financeira:",
        error
      );

      return res.status(500).json({
        message:
          "Não foi possível atualizar a preferência de comunicação.",
      });
    }
  }
);


app.put(
  "/finance/transactions/:id",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  financeMutationHandler("UPDATE")
);

app.patch(
  "/finance/transactions/:id/pay",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR", "SECRETARIA"]),
  financeMutationHandler("PAY")
);


app.patch(
  "/finance/transactions/:id/cancel",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  financeMutationHandler("CANCEL")
);

app.delete(
  "/finance/transactions/:id",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res: any) => {
    const id =
      Number(req.params.id);

    if (
      !Number.isInteger(id) ||
      id <= 0
    ) {
      return res.status(400).json({
        code:
          "INVALID_FINANCIAL_TRANSACTION_ID",
        message:
          "ID do lançamento financeiro inválido.",
      });
    }

    const reason =
      typeof req.body?.reason === "string"
        ? req.body.reason.trim()
        : "";

    try {
      const current =
        await prisma.financialTransaction.findUnique({
          where: {
            id,
          },

          include: {
            billingCharge:
              true,

            partnerCommission:
              true,
          },
        });

      if (!current) {
        return res.status(404).json({
          code:
            "FINANCIAL_TRANSACTION_NOT_FOUND",
          message:
            "Lançamento financeiro não encontrado.",
        });
      }

      /*
       * Exclusão definitiva somente para obrigação simples
       * e ainda pendente.
       */
      if (
        current.status !==
        "PENDENTE"
      ) {
        return res.status(409).json({
          code:
            "FINANCIAL_TRANSACTION_DELETE_STATUS_BLOCKED",
          message:
            "Somente lançamentos pendentes podem ser excluídos definitivamente.",
        });
      }

      if (
        isFinancialTransactionConsolidated(
          current
        )
      ) {
        return res.status(409).json({
          code:
            "FINANCIAL_TRANSACTION_CONSOLIDATED",
          message:
            "Este lançamento possui pagamento consolidado e não pode ser excluído.",
        });
      }

      if (
        current.installmentGroupId
      ) {
        return res.status(409).json({
          code:
            "FINANCIAL_PAYMENT_PLAN_LOCKED",
          message:
            "Este lançamento pertence a um plano financeiro. Utilize o fluxo próprio do plano.",
        });
      }

      if (
        current.partnerCommission ||
        current.source ===
          "CONTRATO" ||
        current.source ===
          "COMISSAO_PARCEIRO"
      ) {
        return res.status(409).json({
          code:
            "FINANCIAL_TRANSACTION_ORIGIN_LOCKED",
          message:
            "Este lançamento é protegido pelo fluxo de origem e não pode ser excluído por esta ação.",
        });
      }

      const charge =
        current.billingCharge;

      let bbStatus: string | null =
        null;

      let bbResponse: any =
        null;

      /*
       * Se existe BillingCharge, a justificativa passa
       * a ser obrigatória porque há histórico bancário.
       */
      if (
        charge &&
        !reason
      ) {
        return res.status(400).json({
          code:
            "FINANCIAL_DELETE_REASON_REQUIRED",
          message:
            "Informe a justificativa para excluir um lançamento que possui histórico de cobrança bancária.",
        });
      }

      if (charge) {
        if (
          charge.provider !==
          "BANCO_DO_BRASIL"
        ) {
          return res.status(409).json({
            code:
              "FINANCIAL_DELETE_PROVIDER_UNSUPPORTED",
            message:
              "A cobrança vinculada pertence a um provedor que não possui exclusão bancária segura implementada.",
          });
        }

        /*
         * BillingCharge já CANCELADA:
         * somente aceitamos exclusão quando o estado local
         * comprova que a CobV foi removida pelo recebedor.
         */
        if (
          charge.status ===
          "CANCELADA"
        ) {
          bbStatus =
            String(
              current.chargeStatus ||
              ""
            ).toUpperCase();

          if (
            bbStatus !==
            "REMOVIDA_PELO_USUARIO_RECEBEDOR"
          ) {
            return res.status(409).json({
              code:
                "FINANCIAL_DELETE_CANCELLED_CHARGE_STATE_INVALID",
              bbStatus:
                bbStatus ||
                null,
              message:
                "A cobrança está cancelada localmente, mas não existe confirmação de remoção no Banco do Brasil. A exclusão foi bloqueada.",
            });
          }
        } else {
          if (!charge.txid) {
            return res.status(409).json({
              code:
                "BB_TXID_REQUIRED_FOR_DELETE",
              message:
                "A cobrança possui histórico bancário, mas não possui TXID. A exclusão foi bloqueada.",
            });
          }

          /*
           * Consulta o BB antes de qualquer exclusão local.
           */
          try {
            bbResponse =
              await getBbPixDueCharge(
                charge.txid
              );

            bbStatus =
              String(
                bbResponse?.status ||
                ""
              ).toUpperCase();
          } catch (error: any) {
            console.error(
              "Erro ao consultar CobV BB antes da exclusão financeira:",
              {
                financialTransactionId:
                  current.id,

                billingChargeId:
                  charge.id,

                txid:
                  charge.txid,

                status:
                  error?.response?.status,

                data:
                  error?.response?.data,
              }
            );

            return res.status(502).json({
              code:
                "BB_FINANCIAL_DELETE_PRECHECK_FAILED",
              message:
                "Não foi possível consultar a cobrança no Banco do Brasil. Nenhuma exclusão local foi realizada.",
            });
          }

          /*
           * Cobrança paga jamais pode ser excluída.
           */
          if (
            bbStatus ===
            "CONCLUIDA"
          ) {
            return res.status(409).json({
              code:
                "BB_CHARGE_ALREADY_PAID",
              bbStatus,
              message:
                "O Banco do Brasil informa esta cobrança como CONCLUIDA. Concilie o pagamento antes de qualquer outra operação.",
            });
          }

          /*
           * CobV ativa: remove primeiro no BB.
           */
          if (
            bbStatus ===
            "ATIVA"
          ) {
            try {
              bbResponse =
                await removeBbPixDueCharge(
                  charge.txid
                );

              bbStatus =
                String(
                  bbResponse?.status ||
                  ""
                ).toUpperCase();
            } catch (error: any) {
              console.error(
                "Erro ao remover CobV BB antes da exclusão financeira:",
                {
                  financialTransactionId:
                    current.id,

                  billingChargeId:
                    charge.id,

                  txid:
                    charge.txid,

                  status:
                    error?.response?.status,

                  data:
                    error?.response?.data,
                }
              );

              return res.status(502).json({
                code:
                  "BB_FINANCIAL_DELETE_REMOVAL_FAILED",
                message:
                  "O Banco do Brasil não confirmou a remoção da cobrança. Nenhuma exclusão local foi realizada.",
              });
            }
          }

          /*
           * Só prosseguimos quando o BB confirma que
           * não existe mais CobV ativa.
           */
          if (
            bbStatus !==
            "REMOVIDA_PELO_USUARIO_RECEBEDOR"
          ) {
            return res.status(409).json({
              code:
                "BB_FINANCIAL_DELETE_STATUS_BLOCKED",
              bbStatus:
                bbStatus ||
                null,
              message:
                bbStatus
                  ? `A cobrança está com status ${bbStatus} no Banco do Brasil e não pode ser excluída.`
                  : "O Banco do Brasil não retornou um status válido para a cobrança.",
            });
          }
        }
      }

      const result =
        await prisma.$transaction(
          async (tx) => {
            /*
             * Releitura dentro da transação para reduzir
             * risco de corrida entre o BB e o banco local.
             */
            const fresh =
              await tx.financialTransaction.findUnique({
                where: {
                  id,
                },

                include: {
                  billingCharge:
                    true,

                  partnerCommission:
                    true,
                },
              });

            if (!fresh) {
              return {
                status:
                  404,

                body: {
                  code:
                    "FINANCIAL_TRANSACTION_NOT_FOUND",

                  message:
                    "O lançamento financeiro não está mais disponível.",
                },
              };
            }

            if (
              fresh.status !==
                "PENDENTE" ||
              isFinancialTransactionConsolidated(
                fresh
              )
            ) {
              return {
                status:
                  409,

                body: {
                  code:
                    "FINANCIAL_DELETE_STATE_CHANGED",

                  message:
                    "O estado do lançamento mudou durante a exclusão. Atualize os dados antes de tentar novamente.",
                },
              };
            }

            if (
              fresh.installmentGroupId ||
              fresh.partnerCommission ||
              fresh.source ===
                "CONTRATO" ||
              fresh.source ===
                "COMISSAO_PARCEIRO"
            ) {
              return {
                status:
                  409,

                body: {
                  code:
                    "FINANCIAL_DELETE_PROTECTION_CHANGED",

                  message:
                    "O lançamento passou a possuir vínculo protegido e não pode mais ser excluído.",
                },
              };
            }

            /*
             * A cobrança não pode ter sido trocada enquanto
             * ocorria a consulta/remoção no Banco do Brasil.
             */
            if (
              Boolean(charge) !==
              Boolean(
                fresh.billingCharge
              )
            ) {
              return {
                status:
                  409,

                body: {
                  code:
                    "FINANCIAL_DELETE_BILLING_STATE_CHANGED",

                  message:
                    "O vínculo da cobrança mudou durante a exclusão. Atualize os dados antes de tentar novamente.",
                },
              };
            }

            if (
              charge &&
              fresh.billingCharge &&
              (
                fresh.billingCharge.id !==
                  charge.id ||
                fresh.billingCharge.txid !==
                  charge.txid
              )
            ) {
              return {
                status:
                  409,

                body: {
                  code:
                    "FINANCIAL_DELETE_BILLING_STATE_CHANGED",

                  message:
                    "A cobrança vinculada foi alterada durante a exclusão. Atualize os dados antes de tentar novamente.",
                },
              };
            }

            const transactionSnapshot =
              fresh;

            const billingChargeSnapshot =
              fresh.billingCharge;

            /*
             * FiscalDocument e PaymentDueDateExtension
             * possuem FK ON DELETE SET NULL para BillingCharge.
             * Seus históricos permanecem preservados.
             */
            if (
              fresh.billingCharge
            ) {
              await tx.billingCharge.delete({
                where: {
                  id:
                    fresh.billingCharge.id,
                },
              });
            }

            await tx.financialTransaction.delete({
              where: {
                id:
                  fresh.id,
              },
            });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id ||
                  null,

                userName:
                  req.user?.name ||
                  null,

                userEmail:
                  req.user?.email ||
                  null,

                userRole:
                  req.user?.role ||
                  null,

                ipAddress:
                  req.ip,

                action:
                  "DELETE_FINANCIAL_TRANSACTION",

                entity:
                  "FinancialTransaction",

                entityId:
                  String(
                    fresh.id
                  ),

                description:
                  `Lançamento financeiro ${fresh.id} excluído definitivamente${billingChargeSnapshot ? " após tratamento da cobrança bancária vinculada" : ""}.`,

                metadata:
                  JSON.stringify({
                    reason:
                      reason ||
                      null,

                    bbStatus,

                    billingChargeId:
                      billingChargeSnapshot?.id ||
                      null,

                    txid:
                      billingChargeSnapshot?.txid ||
                      null,

                    pixRevision:
                      billingChargeSnapshot?.pixRevision ??
                      null,

                    transaction:
                      transactionSnapshot,

                    billingCharge:
                      billingChargeSnapshot,
                  }),
              },
            });

            return {
              status:
                200,

              body: {
                deleted:
                  true,

                financialTransactionId:
                  fresh.id,

                billingChargeId:
                  billingChargeSnapshot?.id ||
                  null,

                bbStatus,
              },
            };
          }
        );

      return res
        .status(result.status)
        .json(result.body);
    } catch (error: any) {
      console.error(
        "Erro ao excluir lançamento financeiro com segurança bancária:",
        {
          financialTransactionId:
            id,

          message:
            error?.message,

          status:
            error?.response?.status,

          data:
            error?.response?.data,
        }
      );

      return res.status(500).json({
        code:
          "FINANCIAL_TRANSACTION_DELETE_FAILED",
        message:
          "Não foi possível excluir o lançamento financeiro com segurança.",
      });
    }
  }
);


app.delete(
  "/finance/payment-plans/:installmentGroupId/permanent",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: any, res) => {
    const installmentGroupId =
      String(
        req.params.installmentGroupId ||
        ""
      ).trim();

    if (!installmentGroupId) {
      return res.status(400).json({
        message:
          "Identificador do plano financeiro inválido.",
      });
    }

    try {
      const outcome =
        await prisma.$transaction(
          async (tx) => {
            const transactions =
              await tx.financialTransaction.findMany({
                where: {
                  installmentGroupId,
                },

                include: {
                  billingCharge:
                    true,

                  partnerCommission:
                    true,
                },

                orderBy: [
                  {
                    installmentNumber:
                      "asc",
                  },
                  {
                    id:
                      "asc",
                  },
                ],
              });

            if (
              transactions.length === 0
            ) {
              return {
                status: 404,

                body: {
                  message:
                    "Plano financeiro não encontrado.",
                },
              };
            }

            const protectedTransaction =
              transactions.find(
                (item) =>
                  isFinancialTransactionConsolidated(
                    item
                  ) ||
                  Boolean(
                    item.billingCharge
                  ) ||
                  Boolean(
                    item.partnerCommission
                  ) ||
                  hasFinanceBankEvidence(
                    item
                  ) ||
                  item.source ===
                    "CONTRATO" ||
                  item.source ===
                    "COMISSAO_PARCEIRO"
              );

            if (
              protectedTransaction
            ) {
              return {
                status: 409,

                body: {
                  code:
                    "FINANCIAL_PAYMENT_PLAN_PROTECTED",

                  message:
                    "Este plano não pode ser excluído definitivamente porque possui pagamento, cobrança bancária, contrato ou comissão vinculada.",

                  transactionId:
                    protectedTransaction.id,
                },
              };
            }

            const deletedIds =
              transactions.map(
                (item) =>
                  item.id
              );

            const snapshot =
              transactions.map(
                (item) => ({
                  id:
                    item.id,

                  type:
                    item.type,

                  source:
                    item.source,

                  status:
                    item.status,

                  description:
                    item.description,

                  amount:
                    item.amount,

                  amountCents:
                    item.amountCents,

                  dueDate:
                    item.dueDate,

                  clientId:
                    item.clientId,

                  clientName:
                    item.clientName,

                  installmentNumber:
                    item.installmentNumber,

                  totalInstallments:
                    item.totalInstallments,
                })
              );

            await tx.financialTransaction.deleteMany({
              where: {
                installmentGroupId,
              },
            });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id ||
                  null,

                userName:
                  req.user?.name ||
                  null,

                userEmail:
                  req.user?.email ||
                  null,

                userRole:
                  req.user?.role ||
                  null,

                action:
                  "PERMANENT_DELETE_FINANCIAL_PAYMENT_PLAN",

                entity:
                  "FinancialTransaction",

                entityId:
                  installmentGroupId,

                description:
                  `Plano financeiro ${installmentGroupId} excluído definitivamente.`,

                ipAddress:
                  req.ip,

                metadata:
                  JSON.stringify({
                    installmentGroupId,

                    deletedIds,

                    transactions:
                      snapshot,
                  }),
              },
            });

            return {
              status: 200,

              body: {
                deleted: true,

                installmentGroupId,

                deletedCount:
                  transactions.length,

                deletedIds,
              },
            };
          }
        );

      return res
        .status(outcome.status)
        .json(outcome.body);

    } catch (error) {
      console.error(
        "Erro ao excluir definitivamente plano financeiro:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao excluir definitivamente o plano financeiro.",
      });
    }
  }
);

app.delete(
  "/finance/fixed-costs/:id",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID do custo fixo inválido.",
        });
      }

      const fixedCost = await prisma.fixedCost.findUnique({
        where: { id },
      });

      if (!fixedCost) {
        return res.status(404).json({
          message: "Custo fixo não encontrado.",
        });
      }

      await prisma.fixedCost.update({
        where: { id },
        data: {
          active: false,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: (req as any).user?.id,
          userName: (req as any).user?.name,
          userEmail: (req as any).user?.email,
          userRole: (req as any).user?.role,
          action: "DISABLE_FIXED_COST",
          entity: "FixedCost",
          entityId: String(id),
          description: `Custo fixo desativado: ${fixedCost.description}.`,
          ipAddress: req.ip,
        },
      });

      return res.status(204).send();
    } catch (error) {
      console.error("Erro ao desativar custo fixo:", error);

      return res.status(500).json({
        message: "Erro ao desativar custo fixo.",
      });
    }
  }
);

app.delete(
  "/finance/salaries/:id",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID do salário inválido.",
        });
      }

      const salary = await prisma.employeeSalary.findUnique({
        where: { id },
      });

      if (!salary) {
        return res.status(404).json({
          message: "Salário não encontrado.",
        });
      }

      await prisma.employeeSalary.update({
        where: { id },
        data: {
          active: false,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: (req as any).user?.id,
          userName: (req as any).user?.name,
          userEmail: (req as any).user?.email,
          userRole: (req as any).user?.role,
          action: "DISABLE_EMPLOYEE_SALARY",
          entity: "EmployeeSalary",
          entityId: String(id),
          description: `Salário desativado: ${salary.employeeName}.`,
          ipAddress: req.ip,
        },
      });

      return res.status(204).send();
    } catch (error) {
      console.error("Erro ao desativar salário:", error);

      return res.status(500).json({
        message: "Erro ao desativar salário.",
      });
    }
  }
);

app.delete(
  "/finance/categories/:id",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID da categoria inválido.",
        });
      }

      const category = await prisma.financialCategory.findUnique({
        where: { id },
        include: {
          transactions: true,
          fixedCosts: true,
          salaries: true,
        },
      });

      if (!category) {
        return res.status(404).json({
          message: "Categoria não encontrada.",
        });
      }

      await prisma.financialCategory.update({
        where: { id },
        data: {
          active: false,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: (req as any).user?.id,
          userName: (req as any).user?.name,
          userEmail: (req as any).user?.email,
          userRole: (req as any).user?.role,
          action: "DISABLE_FINANCIAL_CATEGORY",
          entity: "FinancialCategory",
          entityId: String(id),
          description: `Categoria financeira desativada: ${category.name}.`,
          ipAddress: req.ip,
        },
      });

      return res.status(204).send();
    } catch (error) {
      console.error("Erro ao desativar categoria financeira:", error);

      return res.status(500).json({
        message: "Erro ao desativar categoria financeira.",
      });
    }
  }
);


// ======================================================
// EXCLUSÃO DEFINITIVA ADMINISTRATIVA
// ======================================================

app.delete(
  "/finance/fixed-costs/:id/permanent",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: any, res) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        message: "ID do custo fixo inválido.",
      });
    }

    try {
      const result = await prisma.$transaction(
        async (tx) => {
          const item =
            await tx.fixedCost.findUnique({
              where: { id },
            });

          if (!item) {
            return null;
          }

          await tx.fixedCost.delete({
            where: { id },
          });

          await tx.auditLog.create({
            data: {
              userId:
                req.user?.id || null,

              userName:
                req.user?.name || null,

              userEmail:
                req.user?.email || null,

              userRole:
                req.user?.role || null,

              action:
                "PERMANENT_DELETE_FIXED_COST",

              entity:
                "FixedCost",

              entityId:
                String(item.id),

              description:
                `Custo fixo ${item.description} excluído definitivamente.`,

              ipAddress:
                req.ip,

              metadata:
                JSON.stringify({
                  id:
                    item.id,

                  description:
                    item.description,

                  amount:
                    item.amount,

                  amountCents:
                    item.amountCents,

                  dueDay:
                    item.dueDay,

                  categoryId:
                    item.categoryId,

                  active:
                    item.active,
                }),
            },
          });

          return item;
        }
      );

      if (!result) {
        return res.status(404).json({
          message:
            "Custo fixo não encontrado.",
        });
      }

      return res.status(200).json({
        deleted: true,
        id: result.id,
      });
    } catch (error) {
      console.error(
        "Erro ao excluir definitivamente custo fixo:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao excluir definitivamente o custo fixo.",
      });
    }
  }
);

app.delete(
  "/finance/salaries/:id/permanent",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: any, res) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        message: "ID do salário inválido.",
      });
    }

    try {
      const result = await prisma.$transaction(
        async (tx) => {
          const item =
            await tx.employeeSalary.findUnique({
              where: { id },
            });

          if (!item) {
            return null;
          }

          await tx.employeeSalary.delete({
            where: { id },
          });

          await tx.auditLog.create({
            data: {
              userId:
                req.user?.id || null,

              userName:
                req.user?.name || null,

              userEmail:
                req.user?.email || null,

              userRole:
                req.user?.role || null,

              action:
                "PERMANENT_DELETE_EMPLOYEE_SALARY",

              entity:
                "EmployeeSalary",

              entityId:
                String(item.id),

              description:
                `Salário de ${item.employeeName} excluído definitivamente.`,

              ipAddress:
                req.ip,

              metadata:
                JSON.stringify({
                  id:
                    item.id,

                  employeeName:
                    item.employeeName,

                  roleDescription:
                    item.roleDescription,

                  amount:
                    item.amount,

                  amountCents:
                    item.amountCents,

                  dueDay:
                    item.dueDay,

                  categoryId:
                    item.categoryId,

                  active:
                    item.active,
                }),
            },
          });

          return item;
        }
      );

      if (!result) {
        return res.status(404).json({
          message:
            "Salário não encontrado.",
        });
      }

      return res.status(200).json({
        deleted: true,
        id: result.id,
      });
    } catch (error) {
      console.error(
        "Erro ao excluir definitivamente salário:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao excluir definitivamente o salário.",
      });
    }
  }
);

app.delete(
  "/finance/categories/:id/permanent",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: any, res) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        message:
          "ID da categoria inválido.",
      });
    }

    try {
      const result = await prisma.$transaction(
        async (tx) => {
          const category =
            await tx.financialCategory.findUnique({
              where: { id },

              include: {
                _count: {
                  select: {
                    transactions: true,
                    fixedCosts: true,
                    salaries: true,
                  },
                },
              },
            });

          if (!category) {
            return {
              status: 404,
              body: {
                message:
                  "Categoria não encontrada.",
              },
            };
          }

          const dependencies =
            category._count.transactions +
            category._count.fixedCosts +
            category._count.salaries;

          if (dependencies > 0) {
            return {
              status: 409,
              body: {
                code:
                  "FINANCIAL_CATEGORY_IN_USE",

                message:
                  "Esta categoria não pode ser excluída definitivamente porque ainda está vinculada a registros financeiros.",

                dependencies: {
                  transactions:
                    category._count.transactions,

                  fixedCosts:
                    category._count.fixedCosts,

                  salaries:
                    category._count.salaries,
                },
              },
            };
          }

          await tx.financialCategory.delete({
            where: { id },
          });

          await tx.auditLog.create({
            data: {
              userId:
                req.user?.id || null,

              userName:
                req.user?.name || null,

              userEmail:
                req.user?.email || null,

              userRole:
                req.user?.role || null,

              action:
                "PERMANENT_DELETE_FINANCIAL_CATEGORY",

              entity:
                "FinancialCategory",

              entityId:
                String(category.id),

              description:
                `Categoria financeira ${category.name} excluída definitivamente.`,

              ipAddress:
                req.ip,

              metadata:
                JSON.stringify({
                  id:
                    category.id,

                  name:
                    category.name,

                  type:
                    category.type,

                  color:
                    category.color,

                  active:
                    category.active,
                }),
            },
          });

          return {
            status: 200,
            body: {
              deleted: true,
              id: category.id,
            },
          };
        }
      );

      return res
        .status(result.status)
        .json(result.body);
    } catch (error) {
      console.error(
        "Erro ao excluir definitivamente categoria financeira:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao excluir definitivamente a categoria financeira.",
      });
    }
  }
);

// ======================================================
// CUSTOS ASSUMIDOS PELOS SÓCIOS / GERENTES
// ======================================================

function isValidManagerExpenseCompetence(value: unknown) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(
    String(value || "").trim()
  );
}

function parseManagerExpenseDate(
  value: unknown,
  competenceMonth: string
) {
  const raw = String(value || "").trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new Error(
      "Data da despesa inválida. Utilize o formato YYYY-MM-DD."
    );
  }

  if (!raw.startsWith(`${competenceMonth}-`)) {
    throw new Error(
      "A data da despesa deve pertencer à competência informada."
    );
  }

  // Meio-dia UTC evita deslocamento de calendário por timezone.
  const parsed = new Date(`${raw}T12:00:00.000Z`);

  if (Number.isNaN(parsed.getTime())) {
    throw new Error("Data da despesa inválida.");
  }

  const normalized = parsed.toISOString().slice(0, 10);

  if (normalized !== raw) {
    throw new Error("Data da despesa inválida.");
  }

  return parsed;
}

function removeManagerExpenseFile(
  filePath?: string | null
) {
  if (!filePath) return;

  try {
    const resolved = path.resolve(filePath);
    const privateRoot =
      path.resolve(managerExpenseReceiptsDir) + path.sep;

    if (!resolved.startsWith(privateRoot)) {
      console.error(
        "Recusa ao remover comprovante fora do diretório privado:",
        resolved
      );
      return;
    }

    if (fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
  } catch (error) {
    console.error(
      "Erro ao remover comprovante de custo de gerente:",
      error
    );
  }
}

function serializeManagerExpense(item: any) {
  return {
    id: item.id,
    managerUserId: item.managerUserId,
    competenceMonth: item.competenceMonth,
    expenseDate: item.expenseDate,
    description: item.description,
    amountCents: item.amountCents,
    notes: item.notes,
    status: item.status,
    reimbursedAt: item.reimbursedAt,
    reimbursementNotes: item.reimbursementNotes,

    hasReceipt: Boolean(
      item.receiptStoredName &&
      item.receiptPath
    ),

    receiptOriginalName:
      item.receiptOriginalName || null,

    receiptMimeType:
      item.receiptMimeType || null,

    receiptSize:
      item.receiptSize || null,

    manager: item.manager
      ? {
          id: item.manager.id,
          name: item.manager.name,
          email: item.manager.email,
        }
      : null,

    createdBy: item.createdBy
      ? {
          id: item.createdBy.id,
          name: item.createdBy.name,
          email: item.createdBy.email,
        }
      : null,

    updatedBy: item.updatedBy
      ? {
          id: item.updatedBy.id,
          name: item.updatedBy.name,
          email: item.updatedBy.email,
        }
      : null,

    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

app.get(
  "/finance/manager-expenses/managers",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (_req, res) => {
    try {
      const managers = await prisma.user.findMany({
        where: {
          role: "GERENTE",
          active: true,
        },
        orderBy: {
          name: "asc",
        },
        select: {
          id: true,
          name: true,
          email: true,
        },
      });

      return res.json(managers);
    } catch (error) {
      console.error(
        "Erro ao listar gerentes para custos:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao listar gerentes disponíveis.",
      });
    }
  }
);

app.get(
  "/finance/manager-expenses",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const competenceMonth =
        String(
          req.query.competenceMonth || ""
        ).trim();

      if (
        !isValidManagerExpenseCompetence(
          competenceMonth
        )
      ) {
        return res.status(400).json({
          message:
            "Competência inválida. Utilize YYYY-MM.",
        });
      }

      const [expenses, month, managers] =
        await Promise.all([
          prisma.managerExpense.findMany({
            where: {
              competenceMonth,
            },
            orderBy: [
              {
                expenseDate: "desc",
              },
              {
                id: "desc",
              },
            ],
            include: {
              manager: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                },
              },
              createdBy: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                },
              },
              updatedBy: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                },
              },
            },
          }),

          prisma.managerExpenseMonth.findUnique({
            where: {
              competenceMonth,
            },
            include: {
              closedBy: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                },
              },
              reopenedBy: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                },
              },
            },
          }),

          prisma.user.findMany({
            where: {
              role: "GERENTE",
              active: true,
            },
            orderBy: {
              name: "asc",
            },
            select: {
              id: true,
              name: true,
              email: true,
            },
          }),
        ]);

      const byManager = managers.map(
        (manager) => {
          const items = expenses.filter(
            (expense) =>
              expense.managerUserId ===
              manager.id
          );

          const amountCents =
            items
              .filter(
                (item) =>
                  item.status !== "CANCELADO"
              )
              .reduce(
                (sum, item) =>
                  sum + item.amountCents,
                0
              );

          const reimbursedCents =
            items
              .filter(
                (item) =>
                  item.status === "RESTITUIDO"
              )
              .reduce(
                (sum, item) =>
                  sum + item.amountCents,
                0
              );

          const pendingCents =
            items
              .filter(
                (item) =>
                  item.status ===
                  "PENDENTE_RESTITUICAO"
              )
              .reduce(
                (sum, item) =>
                  sum + item.amountCents,
                0
              );

          const cancelledCents =
            items
              .filter(
                (item) =>
                  item.status === "CANCELADO"
              )
              .reduce(
                (sum, item) =>
                  sum + item.amountCents,
                0
              );

          return {
            managerUserId: manager.id,
            managerName: manager.name,
            managerEmail: manager.email,
            amountCents,
            reimbursedCents,
            pendingCents,
            cancelledCents,
          };
        }
      );

      const totals = byManager.reduce(
        (acc, item) => ({
          amountCents:
            acc.amountCents +
            item.amountCents,

          reimbursedCents:
            acc.reimbursedCents +
            item.reimbursedCents,

          pendingCents:
            acc.pendingCents +
            item.pendingCents,

          cancelledCents:
            acc.cancelledCents +
            item.cancelledCents,
        }),
        {
          amountCents: 0,
          reimbursedCents: 0,
          pendingCents: 0,
          cancelledCents: 0,
        }
      );

      return res.json({
        competenceMonth,

        month: month
          ? {
              id: month.id,
              status: month.status,
              closedAt: month.closedAt,
              closedBy: month.closedBy,
              reopenedAt: month.reopenedAt,
              reopenedBy: month.reopenedBy,
              notes: month.notes,
            }
          : {
              id: null,
              status: "ABERTO",
              closedAt: null,
              closedBy: null,
              reopenedAt: null,
              reopenedBy: null,
              notes: null,
            },

        totals,
        byManager,

        expenses:
          expenses.map(
            serializeManagerExpense
          ),
      });
    } catch (error) {
      console.error(
        "Erro ao listar custos dos gerentes:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao carregar custos dos gerentes.",
      });
    }
  }
);

app.post(
  "/finance/manager-expenses",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  managerExpenseReceiptUpload,
  async (req: AuthRequest, res) => {
    const uploadedPath =
      req.file?.path || null;

    try {
      if (!req.file) {
        return res.status(400).json({
          message:
            "O comprovante de pagamento é obrigatório.",
        });
      }

      const managerUserId =
        Number(req.body?.managerUserId);

      const competenceMonth =
        String(
          req.body?.competenceMonth || ""
        ).trim();

      const description =
        String(
          req.body?.description || ""
        ).trim();

      const notes =
        String(req.body?.notes || "").trim() ||
        null;

      if (
        !Number.isInteger(managerUserId) ||
        managerUserId <= 0
      ) {
        removeManagerExpenseFile(
          uploadedPath
        );

        return res.status(400).json({
          message:
            "Gerente pagador inválido.",
        });
      }

      if (
        !isValidManagerExpenseCompetence(
          competenceMonth
        )
      ) {
        removeManagerExpenseFile(
          uploadedPath
        );

        return res.status(400).json({
          message:
            "Competência inválida. Utilize YYYY-MM.",
        });
      }

      if (!description) {
        removeManagerExpenseFile(
          uploadedPath
        );

        return res.status(400).json({
          message:
            "A descrição do custo é obrigatória.",
        });
      }

      let expenseDate: Date;

      try {
        expenseDate =
          parseManagerExpenseDate(
            req.body?.expenseDate,
            competenceMonth
          );
      } catch (error) {
        removeManagerExpenseFile(
          uploadedPath
        );

        return res.status(400).json({
          message:
            error instanceof Error
              ? error.message
              : "Data da despesa inválida.",
        });
      }

      let amountCents: number;

      try {
        amountCents =
          reaisInputToCents(
            req.body?.amount,
            "Valor do custo"
          );
      } catch (error) {
        removeManagerExpenseFile(
          uploadedPath
        );

        return res.status(400).json({
          message:
            error instanceof Error
              ? error.message
              : "Valor do custo inválido.",
        });
      }

      if (
        !Number.isInteger(amountCents) ||
        amountCents <= 0
      ) {
        removeManagerExpenseFile(
          uploadedPath
        );

        return res.status(400).json({
          message:
            "O valor do custo deve ser maior que zero.",
        });
      }

      const [manager, month] =
        await Promise.all([
          prisma.user.findFirst({
            where: {
              id: managerUserId,
              role: "GERENTE",
              active: true,
            },
            select: {
              id: true,
              name: true,
              email: true,
            },
          }),

          prisma.managerExpenseMonth.findUnique({
            where: {
              competenceMonth,
            },
          }),
        ]);

      if (!manager) {
        removeManagerExpenseFile(
          uploadedPath
        );

        return res.status(400).json({
          message:
            "O usuário informado não é um gerente ativo.",
        });
      }

      if (month?.status === "FECHADO") {
        removeManagerExpenseFile(
          uploadedPath
        );

        return res.status(409).json({
          message:
            "A competência está fechada e não aceita novos custos.",
        });
      }

      const created =
        await prisma.$transaction(
          async (tx) => {
            const expense =
              await tx.managerExpense.create({
                data: {
                  managerUserId,
                  competenceMonth,
                  expenseDate,
                  description,
                  amountCents,
                  notes,

                  receiptOriginalName:
                    req.file!.originalname,

                  receiptStoredName:
                    req.file!.filename,

                  receiptMimeType:
                    req.file!.mimetype,

                  receiptSize:
                    req.file!.size,

                  receiptPath:
                    path.resolve(
                      req.file!.path
                    ),

                  createdById:
                    req.user?.id || null,

                  updatedById:
                    req.user?.id || null,
                },

                include: {
                  manager: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },

                  createdBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },

                  updatedBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },
                },
              });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id || null,

                userName:
                  req.user?.name || null,

                userEmail:
                  req.user?.email || null,

                userRole:
                  req.user?.role || null,

                action:
                  "CREATE_MANAGER_EXPENSE",

                entity:
                  "ManagerExpense",

                entityId:
                  String(expense.id),

                description:
                  `Custo de ${manager.name} cadastrado: ${description}.`,

                ipAddress:
                  req.ip,

                metadata:
                  JSON.stringify({
                    managerUserId,
                    managerName:
                      manager.name,
                    competenceMonth,
                    expenseDate:
                      expenseDate.toISOString(),
                    description,
                    amountCents,
                    receiptOriginalName:
                      req.file!.originalname,
                    receiptMimeType:
                      req.file!.mimetype,
                    receiptSize:
                      req.file!.size,
                  }),
              },
            });

            return expense;
          }
        );

      return res
        .status(201)
        .json(
          serializeManagerExpense(
            created
          )
        );
    } catch (error) {
      removeManagerExpenseFile(
        uploadedPath
      );

      console.error(
        "Erro ao cadastrar custo de gerente:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao cadastrar custo do gerente.",
      });
    }
  }
);

app.get(
  "/finance/manager-expenses/:id/receipt",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const id = Number(req.params.id);

      if (
        !Number.isInteger(id) ||
        id <= 0
      ) {
        return res.status(400).json({
          message:
            "ID do custo inválido.",
        });
      }

      const expense =
        await prisma.managerExpense.findUnique({
          where: {
            id,
          },

          select: {
            id: true,
            receiptOriginalName: true,
            receiptMimeType: true,
            receiptPath: true,
          },
        });

      if (!expense) {
        return res.status(404).json({
          message:
            "Custo não encontrado.",
        });
      }

      if (!expense.receiptPath) {
        return res.status(404).json({
          message:
            "Este custo não possui comprovante.",
        });
      }

      const resolvedPath =
        path.resolve(
          expense.receiptPath
        );

      const privateRoot =
        path.resolve(
          managerExpenseReceiptsDir
        ) + path.sep;

      if (
        !resolvedPath.startsWith(
          privateRoot
        )
      ) {
        console.error(
          `Caminho inválido de comprovante no custo ${id}:`,
          resolvedPath
        );

        return res.status(500).json({
          message:
            "Caminho do comprovante inválido.",
        });
      }

      if (
        !fs.existsSync(
          resolvedPath
        )
      ) {
        return res.status(404).json({
          message:
            "Arquivo do comprovante não encontrado.",
        });
      }

      if (
        expense.receiptMimeType
      ) {
        res.type(
          expense.receiptMimeType
        );
      }

      const downloadName =
        expense.receiptOriginalName ||
        `comprovante-${id}`;

      res.setHeader(
        "Content-Disposition",
        `inline; filename*=UTF-8''${encodeURIComponent(
          downloadName
        )}`
      );

      return res.sendFile(
        resolvedPath
      );
    } catch (error) {
      console.error(
        "Erro ao consultar comprovante de custo:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao consultar comprovante.",
      });
    }
  }
);


// ======================================================
// CUSTOS DOS GERENTES — EDIÇÃO / RESTITUIÇÃO / FECHAMENTO
// ======================================================

app.put(
  "/finance/manager-expenses/:id",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          message: "ID do custo inválido.",
        });
      }

      const current =
        await prisma.managerExpense.findUnique({
          where: { id },
          include: {
            manager: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
        });

      if (!current) {
        return res.status(404).json({
          message: "Custo não encontrado.",
        });
      }

      if (current.status !== "PENDENTE_RESTITUICAO") {
        return res.status(409).json({
          message:
            "Somente custos pendentes de restituição podem ser editados.",
        });
      }

      const currentMonth =
        await prisma.managerExpenseMonth.findUnique({
          where: {
            competenceMonth:
              current.competenceMonth,
          },
        });

      if (currentMonth?.status === "FECHADO") {
        return res.status(409).json({
          message:
            "A competência está fechada e não permite alterações.",
        });
      }

      const competenceMonth =
        req.body?.competenceMonth !== undefined
          ? String(
              req.body.competenceMonth
            ).trim()
          : current.competenceMonth;

      if (
        !isValidManagerExpenseCompetence(
          competenceMonth
        )
      ) {
        return res.status(400).json({
          message:
            "Competência inválida. Utilize YYYY-MM.",
        });
      }

      if (
        competenceMonth !==
        current.competenceMonth
      ) {
        const destinationMonth =
          await prisma.managerExpenseMonth.findUnique({
            where: {
              competenceMonth,
            },
          });

        if (
          destinationMonth?.status ===
          "FECHADO"
        ) {
          return res.status(409).json({
            message:
              "A competência de destino está fechada.",
          });
        }
      }

      const description =
        req.body?.description !== undefined
          ? String(
              req.body.description
            ).trim()
          : current.description;

      if (!description) {
        return res.status(400).json({
          message:
            "A descrição do custo é obrigatória.",
        });
      }

      let expenseDate =
        current.expenseDate;

      if (
        req.body?.expenseDate !==
          undefined ||
        competenceMonth !==
          current.competenceMonth
      ) {
        const dateInput =
          req.body?.expenseDate !== undefined
            ? req.body.expenseDate
            : current.expenseDate
                .toISOString()
                .slice(0, 10);

        try {
          expenseDate =
            parseManagerExpenseDate(
              dateInput,
              competenceMonth
            );
        } catch (error) {
          return res.status(400).json({
            message:
              error instanceof Error
                ? error.message
                : "Data da despesa inválida.",
          });
        }
      }

      let managerUserId =
        current.managerUserId;

      if (
        req.body?.managerUserId !== undefined
      ) {
        managerUserId =
          Number(
            req.body.managerUserId
          );

        if (
          !Number.isInteger(
            managerUserId
          ) ||
          managerUserId <= 0
        ) {
          return res.status(400).json({
            message:
              "Gerente pagador inválido.",
          });
        }

        const manager =
          await prisma.user.findFirst({
            where: {
              id: managerUserId,
              role: "GERENTE",
              active: true,
            },
            select: {
              id: true,
            },
          });

        if (!manager) {
          return res.status(400).json({
            message:
              "O usuário informado não é um gerente ativo.",
          });
        }
      }

      let amountCents =
        current.amountCents;

      if (
        req.body?.amount !== undefined
      ) {
        try {
          amountCents =
            reaisInputToCents(
              req.body.amount,
              "Valor do custo"
            );
        } catch (error) {
          return res.status(400).json({
            message:
              error instanceof Error
                ? error.message
                : "Valor do custo inválido.",
          });
        }

        if (
          !Number.isInteger(
            amountCents
          ) ||
          amountCents <= 0
        ) {
          return res.status(400).json({
            message:
              "O valor do custo deve ser maior que zero.",
          });
        }
      }

      const notes =
        req.body?.notes !== undefined
          ? (
              String(
                req.body.notes || ""
              ).trim() || null
            )
          : current.notes;

      const updated =
        await prisma.$transaction(
          async (tx) => {
            const expense =
              await tx.managerExpense.update({
                where: { id },

                data: {
                  managerUserId,
                  competenceMonth,
                  expenseDate,
                  description,
                  amountCents,
                  notes,
                  updatedById:
                    req.user?.id || null,
                },

                include: {
                  manager: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },

                  createdBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },

                  updatedBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },
                },
              });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id || null,
                userName:
                  req.user?.name || null,
                userEmail:
                  req.user?.email || null,
                userRole:
                  req.user?.role || null,

                action:
                  "UPDATE_MANAGER_EXPENSE",

                entity:
                  "ManagerExpense",

                entityId:
                  String(id),

                description:
                  `Custo de gerente alterado: ${expense.description}.`,

                ipAddress:
                  req.ip,

                metadata:
                  JSON.stringify({
                    before: {
                      managerUserId:
                        current.managerUserId,
                      competenceMonth:
                        current.competenceMonth,
                      expenseDate:
                        current.expenseDate,
                      description:
                        current.description,
                      amountCents:
                        current.amountCents,
                      notes:
                        current.notes,
                    },

                    after: {
                      managerUserId:
                        expense.managerUserId,
                      competenceMonth:
                        expense.competenceMonth,
                      expenseDate:
                        expense.expenseDate,
                      description:
                        expense.description,
                      amountCents:
                        expense.amountCents,
                      notes:
                        expense.notes,
                    },
                  }),
              },
            });

            return expense;
          }
        );

      return res.json(
        serializeManagerExpense(
          updated
        )
      );
    } catch (error) {
      console.error(
        "Erro ao editar custo de gerente:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao editar custo do gerente.",
      });
    }
  }
);

app.delete(
  "/finance/manager-expenses/:id",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          message: "ID do custo inválido.",
        });
      }

      const current =
        await prisma.managerExpense.findUnique({
          where: { id },
          include: {
            manager: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        });

      if (!current) {
        return res.status(404).json({
          message: "Custo não encontrado.",
        });
      }

      if (
        current.status !==
        "PENDENTE_RESTITUICAO"
      ) {
        return res.status(409).json({
          message:
            "Somente custos pendentes podem ser excluídos.",
        });
      }

      const month =
        await prisma.managerExpenseMonth.findUnique({
          where: {
            competenceMonth:
              current.competenceMonth,
          },
        });

      if (
        month?.status === "FECHADO"
      ) {
        return res.status(409).json({
          message:
            "A competência está fechada e não permite exclusão.",
        });
      }

      await prisma.$transaction(
        async (tx) => {
          await tx.auditLog.create({
            data: {
              userId:
                req.user?.id || null,
              userName:
                req.user?.name || null,
              userEmail:
                req.user?.email || null,
              userRole:
                req.user?.role || null,

              action:
                "DELETE_MANAGER_EXPENSE",

              entity:
                "ManagerExpense",

              entityId:
                String(id),

              description:
                `Custo de ${current.manager.name} excluído: ${current.description}.`,

              ipAddress:
                req.ip,

              metadata:
                JSON.stringify({
                  id:
                    current.id,
                  managerUserId:
                    current.managerUserId,
                  managerName:
                    current.manager.name,
                  competenceMonth:
                    current.competenceMonth,
                  expenseDate:
                    current.expenseDate,
                  description:
                    current.description,
                  amountCents:
                    current.amountCents,
                  notes:
                    current.notes,
                  receiptOriginalName:
                    current.receiptOriginalName,
                  receiptMimeType:
                    current.receiptMimeType,
                  receiptSize:
                    current.receiptSize,
                }),
            },
          });

          await tx.managerExpense.delete({
            where: { id },
          });
        }
      );

      removeManagerExpenseFile(
        current.receiptPath
      );

      return res.status(200).json({
        deleted: true,
        id,
      });
    } catch (error) {
      console.error(
        "Erro ao excluir custo de gerente:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao excluir custo do gerente.",
      });
    }
  }
);

app.post(
  "/finance/manager-expenses/:id/cancel",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          message: "ID do custo inválido.",
        });
      }

      const reason =
        String(
          req.body?.reason || ""
        ).trim();

      if (reason.length < 5) {
        return res.status(400).json({
          message:
            "Informe uma justificativa para o cancelamento.",
        });
      }

      const current =
        await prisma.managerExpense.findUnique({
          where: { id },
          include: {
            manager: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
        });

      if (!current) {
        return res.status(404).json({
          message: "Custo não encontrado.",
        });
      }

      if (
        current.status !==
        "PENDENTE_RESTITUICAO"
      ) {
        return res.status(409).json({
          message:
            "Somente custos pendentes podem ser cancelados.",
        });
      }

      const month =
        await prisma.managerExpenseMonth.findUnique({
          where: {
            competenceMonth:
              current.competenceMonth,
          },
        });

      if (
        month?.status === "FECHADO"
      ) {
        return res.status(409).json({
          message:
            "A competência está fechada e não permite cancelamento.",
        });
      }

      const updated =
        await prisma.$transaction(
          async (tx) => {
            const expense =
              await tx.managerExpense.update({
                where: { id },

                data: {
                  status: "CANCELADO",
                  reimbursementNotes:
                    reason,
                  updatedById:
                    req.user?.id || null,
                },

                include: {
                  manager: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },

                  createdBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },

                  updatedBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },
                },
              });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id || null,
                userName:
                  req.user?.name || null,
                userEmail:
                  req.user?.email || null,
                userRole:
                  req.user?.role || null,

                action:
                  "CANCEL_MANAGER_EXPENSE",

                entity:
                  "ManagerExpense",

                entityId:
                  String(id),

                description:
                  `Custo cancelado: ${current.description}.`,

                ipAddress:
                  req.ip,

                metadata:
                  JSON.stringify({
                    reason,
                    managerUserId:
                      current.managerUserId,
                    competenceMonth:
                      current.competenceMonth,
                    amountCents:
                      current.amountCents,
                  }),
              },
            });

            return expense;
          }
        );

      return res.json(
        serializeManagerExpense(
          updated
        )
      );
    } catch (error) {
      console.error(
        "Erro ao cancelar custo de gerente:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao cancelar custo do gerente.",
      });
    }
  }
);

app.post(
  "/finance/manager-expenses/:id/reimburse",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          message: "ID do custo inválido.",
        });
      }

      const current =
        await prisma.managerExpense.findUnique({
          where: { id },
          include: {
            manager: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
        });

      if (!current) {
        return res.status(404).json({
          message: "Custo não encontrado.",
        });
      }

      if (
        current.status !==
        "PENDENTE_RESTITUICAO"
      ) {
        return res.status(409).json({
          message:
            "Somente custos pendentes podem ser restituídos.",
        });
      }

      const month =
        await prisma.managerExpenseMonth.findUnique({
          where: {
            competenceMonth:
              current.competenceMonth,
          },
        });

      if (
        month?.status === "FECHADO"
      ) {
        return res.status(409).json({
          message:
            "A competência está fechada. Reabra o mês antes de alterar restituições.",
        });
      }

      const reimbursementNotes =
        String(
          req.body?.notes || ""
        ).trim() || null;

      const reimbursedAtInput =
        String(
          req.body?.reimbursedAt || ""
        ).trim();

      let reimbursedAt =
        new Date();

      if (reimbursedAtInput) {
        const parsed =
          new Date(
            reimbursedAtInput.length === 10
              ? `${reimbursedAtInput}T12:00:00.000Z`
              : reimbursedAtInput
          );

        if (
          Number.isNaN(
            parsed.getTime()
          )
        ) {
          return res.status(400).json({
            message:
              "Data da restituição inválida.",
          });
        }

        reimbursedAt = parsed;
      }

      const updated =
        await prisma.$transaction(
          async (tx) => {
            const expense =
              await tx.managerExpense.update({
                where: { id },

                data: {
                  status: "RESTITUIDO",
                  reimbursedAt,
                  reimbursementNotes,
                  updatedById:
                    req.user?.id || null,
                },

                include: {
                  manager: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },

                  createdBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },

                  updatedBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },
                },
              });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id || null,
                userName:
                  req.user?.name || null,
                userEmail:
                  req.user?.email || null,
                userRole:
                  req.user?.role || null,

                action:
                  "REIMBURSE_MANAGER_EXPENSE",

                entity:
                  "ManagerExpense",

                entityId:
                  String(id),

                description:
                  `Custo restituído a ${current.manager.name}: ${current.description}.`,

                ipAddress:
                  req.ip,

                metadata:
                  JSON.stringify({
                    managerUserId:
                      current.managerUserId,
                    managerName:
                      current.manager.name,
                    competenceMonth:
                      current.competenceMonth,
                    amountCents:
                      current.amountCents,
                    reimbursedAt,
                    notes:
                      reimbursementNotes,
                  }),
              },
            });

            return expense;
          }
        );

      return res.json(
        serializeManagerExpense(
          updated
        )
      );
    } catch (error) {
      console.error(
        "Erro ao registrar restituição de custo:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao registrar restituição.",
      });
    }
  }
);

app.post(
  "/finance/manager-expense-months/:competence/close",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const competenceMonth =
        String(
          req.params.competence || ""
        ).trim();

      if (
        !isValidManagerExpenseCompetence(
          competenceMonth
        )
      ) {
        return res.status(400).json({
          message:
            "Competência inválida. Utilize YYYY-MM.",
        });
      }

      const existing =
        await prisma.managerExpenseMonth.findUnique({
          where: {
            competenceMonth,
          },
        });

      if (
        existing?.status === "FECHADO"
      ) {
        return res.status(409).json({
          message:
            "Esta competência já está fechada.",
        });
      }

      const notes =
        String(
          req.body?.notes || ""
        ).trim() || null;

      const closed =
        await prisma.$transaction(
          async (tx) => {
            const month =
              await tx.managerExpenseMonth.upsert({
                where: {
                  competenceMonth,
                },

                create: {
                  competenceMonth,
                  status: "FECHADO",
                  closedAt:
                    new Date(),
                  closedById:
                    req.user?.id || null,
                  notes,
                },

                update: {
                  status: "FECHADO",
                  closedAt:
                    new Date(),
                  closedById:
                    req.user?.id || null,
                  notes,
                },

                include: {
                  closedBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },

                  reopenedBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },
                },
              });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id || null,
                userName:
                  req.user?.name || null,
                userEmail:
                  req.user?.email || null,
                userRole:
                  req.user?.role || null,

                action:
                  "CLOSE_MANAGER_EXPENSE_MONTH",

                entity:
                  "ManagerExpenseMonth",

                entityId:
                  String(month.id),

                description:
                  `Competência ${competenceMonth} dos custos dos gerentes fechada.`,

                ipAddress:
                  req.ip,

                metadata:
                  JSON.stringify({
                    competenceMonth,
                    notes,
                  }),
              },
            });

            return month;
          }
        );

      return res.json(closed);
    } catch (error) {
      console.error(
        "Erro ao fechar competência de custos:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao fechar competência.",
      });
    }
  }
);

app.post(
  "/finance/manager-expense-months/:competence/reopen",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const competenceMonth =
        String(
          req.params.competence || ""
        ).trim();

      if (
        !isValidManagerExpenseCompetence(
          competenceMonth
        )
      ) {
        return res.status(400).json({
          message:
            "Competência inválida. Utilize YYYY-MM.",
        });
      }

      const reason =
        String(
          req.body?.reason || ""
        ).trim();

      if (reason.length < 5) {
        return res.status(400).json({
          message:
            "Informe uma justificativa para reabrir a competência.",
        });
      }

      const existing =
        await prisma.managerExpenseMonth.findUnique({
          where: {
            competenceMonth,
          },
        });

      if (!existing) {
        return res.status(404).json({
          message:
            "A competência ainda não possui fechamento registrado.",
        });
      }

      if (
        existing.status !==
        "FECHADO"
      ) {
        return res.status(409).json({
          message:
            "A competência já está aberta.",
        });
      }

      const reopened =
        await prisma.$transaction(
          async (tx) => {
            const month =
              await tx.managerExpenseMonth.update({
                where: {
                  competenceMonth,
                },

                data: {
                  status: "ABERTO",
                  reopenedAt:
                    new Date(),
                  reopenedById:
                    req.user?.id || null,
                  notes:
                    reason,
                },

                include: {
                  closedBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },

                  reopenedBy: {
                    select: {
                      id: true,
                      name: true,
                      email: true,
                    },
                  },
                },
              });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id || null,
                userName:
                  req.user?.name || null,
                userEmail:
                  req.user?.email || null,
                userRole:
                  req.user?.role || null,

                action:
                  "REOPEN_MANAGER_EXPENSE_MONTH",

                entity:
                  "ManagerExpenseMonth",

                entityId:
                  String(month.id),

                description:
                  `Competência ${competenceMonth} dos custos dos gerentes reaberta.`,

                ipAddress:
                  req.ip,

                metadata:
                  JSON.stringify({
                    competenceMonth,
                    reason,
                  }),
              },
            });

            return month;
          }
        );

      return res.json(reopened);
    } catch (error) {
      console.error(
        "Erro ao reabrir competência de custos:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao reabrir competência.",
      });
    }
  }
);

// ------------------------------------------------------
// CUSTOS FIXOS
// ------------------------------------------------------

app.get(
  "/finance/fixed-costs",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (_req, res) => {
    const fixedCosts = await prisma.fixedCost.findMany({
      orderBy: [{ active: "desc" }, { dueDay: "asc" }, { description: "asc" }],
      include: {
        category: true,
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    return res.json(fixedCosts);
  }
);

app.post(
  "/finance/fixed-costs",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    const { description, amount, categoryId, dueDay, active, notes } = req.body;

    if (!description || amount === undefined || amount === null || !dueDay) {
      return res.status(400).json({
        message: "Descrição, valor e dia de vencimento são obrigatórios.",
      });
    }

    const fixedCost = await prisma.fixedCost.create({
      data: {
        description: String(description).trim(),
        amount: legacyReaisFromCents(
          reaisInputToCents(amount, "Valor do custo fixo"),
          "integer-reais"
        ),
        amountCents: reaisInputToCents(amount, "Valor do custo fixo"),
        categoryId: categoryId ? Number(categoryId) : null,
        dueDay: Number(dueDay),
        active: active === undefined ? true : Boolean(active),
        notes: notes || null,
        createdById: req.user?.id || null,
      },
      include: {
        category: true,
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    return res.status(201).json(fixedCost);
  }
);

app.put(
  "/finance/fixed-costs/:id",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const id = Number(req.params.id);
    const { description, amount, categoryId, dueDay, active, notes } = req.body;

    const fixedCost = await prisma.fixedCost.update({
      where: { id },
      data: {
        description,
        amount:
          amount !== undefined
            ? legacyReaisFromCents(
                reaisInputToCents(amount, "Valor do custo fixo"),
                "integer-reais"
              )
            : undefined,
        amountCents:
          amount !== undefined
            ? reaisInputToCents(amount, "Valor do custo fixo")
            : undefined,
        categoryId: categoryId ? Number(categoryId) : null,
        dueDay: dueDay !== undefined ? Number(dueDay) : undefined,
        active: active === undefined ? undefined : Boolean(active),
        notes,
      },
      include: {
        category: true,
      },
    });

    return res.json(fixedCost);
  }
);


// ------------------------------------------------------
// SALÁRIOS / FUNCIONÁRIOS
// ------------------------------------------------------

app.get(
  "/finance/salaries",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (_req, res) => {
    const salaries = await prisma.employeeSalary.findMany({
      orderBy: [{ active: "desc" }, { employeeName: "asc" }],
      include: {
        category: true,
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    return res.json(salaries);
  }
);

app.post(
  "/finance/salaries",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    const {
      employeeName,
      roleDescription,
      amount,
      categoryId,
      dueDay,
      active,
      notes,
    } = req.body;

    if (!employeeName || amount === undefined || amount === null || !dueDay) {
      return res.status(400).json({
        message: "Nome do funcionário, salário e dia de pagamento são obrigatórios.",
      });
    }

    const salary = await prisma.employeeSalary.create({
      data: {
        employeeName: String(employeeName).trim(),
        roleDescription: roleDescription || null,
        amount: legacyReaisFromCents(
          reaisInputToCents(amount, "Valor do salário"),
          "integer-reais"
        ),
        amountCents: reaisInputToCents(amount, "Valor do salário"),
        categoryId: categoryId ? Number(categoryId) : null,
        dueDay: Number(dueDay),
        active: active === undefined ? true : Boolean(active),
        notes: notes || null,
        createdById: req.user?.id || null,
      },
      include: {
        category: true,
      },
    });

    return res.status(201).json(salary);
  }
);

app.put(
  "/finance/salaries/:id",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const id = Number(req.params.id);

    const {
      employeeName,
      roleDescription,
      amount,
      categoryId,
      dueDay,
      active,
      notes,
    } = req.body;

    const salary = await prisma.employeeSalary.update({
      where: { id },
      data: {
        employeeName,
        roleDescription,
        amount:
          amount !== undefined
            ? legacyReaisFromCents(
                reaisInputToCents(amount, "Valor do salário"),
                "integer-reais"
              )
            : undefined,
        amountCents:
          amount !== undefined
            ? reaisInputToCents(amount, "Valor do salário")
            : undefined,
        categoryId: categoryId ? Number(categoryId) : null,
        dueDay: dueDay !== undefined ? Number(dueDay) : undefined,
        active: active === undefined ? undefined : Boolean(active),
        notes,
      },
      include: {
        category: true,
      },
    });

    return res.json(salary);
  }
);

app.patch(
  "/protocols/:id",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const id = Number(req.params.id);

    const {
      serviceTypeId,
      description,
      priority,
      estimatedValue,
      finalValue,
      estimatedValueCents: requestedEstimatedValueCents,
      finalValueCents: requestedFinalValueCents,
      deadlineDate,
      status,
      responsibleUserId,
    } = req.body;

    const estimatedValueCents =
      requestedEstimatedValueCents !== undefined && requestedEstimatedValueCents !== ""
        ? requireCanonicalCents(requestedEstimatedValueCents, "Valor estimado")
        : estimatedValue !== undefined && estimatedValue !== ""
        ? reaisInputToCents(estimatedValue, "Valor estimado legado")
        : undefined;
    const finalValueCents =
      requestedFinalValueCents !== undefined && requestedFinalValueCents !== ""
        ? requireCanonicalCents(requestedFinalValueCents, "Valor final")
        : finalValue !== undefined && finalValue !== ""
        ? reaisInputToCents(finalValue, "Valor final legado")
        : undefined;

    const protocol = await prisma.protocol.update({
      where: { id },
      data: {
        serviceTypeId: serviceTypeId ? Number(serviceTypeId) : undefined,
        description,
        priority,
        estimatedValue:
          estimatedValueCents !== undefined
            ? legacyReaisFromCents(estimatedValueCents, "decimal-reais")
            : undefined,
        estimatedValueCents,
        finalValue:
          finalValueCents !== undefined
            ? legacyReaisFromCents(finalValueCents, "decimal-reais")
            : undefined,
        finalValueCents,
        deadlineDate: deadlineDate ? new Date(deadlineDate) : undefined,
        status,
        responsibleUserId: responsibleUserId
          ? Number(responsibleUserId)
          : undefined,
      },
      include: {
        client: true,
        serviceType: true,
        appointments: {
          include: {
            manager: true,
          },
        },
        documents: true,
        payments: true,
        contracts: true,
      },
    });

    return res.json(protocol);
  }
);
app.delete(
  "/protocols/:id",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const id = Number(req.params.id);

    const { reason } = req.body || {};

    const protocol = await prisma.protocol.update({
      where: { id },
      data: {
        status: "CANCELADO",
        cancelReason: reason || "Cancelado pelo usuário.",
      },
      include: {
        client: true,
        serviceType: true,
      },
    });

    await prisma.appointment.updateMany({
      where: {
        protocolId: id,
        status: {
          not: "CANCELADO",
        },
      },
      data: {
        status: "CANCELADO",
      },
    });

    return res.json({
      message: "Protocolo cancelado com sucesso.",
      protocol,
    });
  }
);

// ======================================================
// EXCLUSÕES / DESATIVAÇÕES ADMINISTRATIVAS
// ======================================================

app.delete(
  "/users/:id",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID do usuário inválido.",
        });
      }

      const user = await prisma.user.findUnique({
        where: { id },
      });

      if (!user) {
        return res.status(404).json({
          message: "Usuário não encontrado.",
        });
      }

      if (user.role === "PROGRAMADOR") {
        const programmersCount = await prisma.user.count({
          where: {
            role: "PROGRAMADOR",
            active: true,
          },
        });

        if (programmersCount <= 1) {
          return res.status(400).json({
            message:
              "Não é possível excluir/desativar o último usuário programador ativo.",
          });
        }
      }

      await prisma.user.update({
        where: { id },
        data: {
          active: false,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: (req as any).user?.id,
          userName: (req as any).user?.name,
          userEmail: (req as any).user?.email,
          userRole: (req as any).user?.role,
          action: "DELETE_USER_SOFT",
          entity: "User",
          entityId: String(id),
          description: `Usuário ${user.name} foi desativado/excluído logicamente.`,
          ipAddress: req.ip,
        },
      });

      return res.status(204).send();
    } catch (error) {
      console.error("Erro ao excluir usuário:", error);

      return res.status(500).json({
        message: "Erro ao excluir usuário.",
      });
    }
  }
);


app.delete(
  "/finance/salaries/:id",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const id = Number(req.params.id);

      const salary = await prisma.employeeSalary.findUnique({
        where: { id },
      });

      if (!salary) {
        return res.status(404).json({
          message: "Salário não encontrado.",
        });
      }

      await prisma.employeeSalary.update({
        where: { id },
        data: {
          active: false,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: (req as any).user?.id,
          userName: (req as any).user?.name,
          userEmail: (req as any).user?.email,
          userRole: (req as any).user?.role,
          action: "DISABLE_EMPLOYEE_SALARY",
          entity: "EmployeeSalary",
          entityId: String(id),
          description: `Salário de "${salary.employeeName}" foi desativado.`,
          ipAddress: req.ip,
        },
      });

      return res.status(204).send();
    } catch (error) {
      console.error("Erro ao excluir salário:", error);

      return res.status(500).json({
        message: "Erro ao excluir salário.",
      });
    }
  }
);

app.post(
  "/protocols/:id/resend-email",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const protocolId = Number(req.params.id);

      if (!protocolId || Number.isNaN(protocolId)) {
        return res.status(400).json({
          message: "ID do protocolo inválido.",
        });
      }

      const protocol = await prisma.protocol.findUnique({
        where: { id: protocolId },
        include: {
          client: true,
          serviceType: true,
          appointments: {
            include: {
              manager: true,
            },
            orderBy: {
              scheduledAt: "desc",
            },
            take: 1,
          },
        },
      });

      if (!protocol) {
        return res.status(404).json({
          message: "Protocolo não encontrado.",
        });
      }

      if (!protocol.appointments.length) {
        return res.status(400).json({
          message: "Este protocolo ainda não possui agendamento para envio.",
        });
      }

      const result = await sendAppointmentNotificationEmail(protocolId);

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id,
          userName: req.user?.name,
          userEmail: req.user?.email,
          userRole: req.user?.role,
          action: "RESEND_APPOINTMENT_EMAIL",
          entity: "Protocol",
          entityId: String(protocolId),
          description: `E-mail de agendamento reenviado para o protocolo ${protocol.protocolNumber}.`,
          metadata: JSON.stringify(result),
        },
      });

      return res.json({
        message: result.sent
          ? "E-mail reenviado com sucesso."
          : "E-mail não enviado.",
        result,
      });
    } catch (err) {
      console.error("Erro na rota de reenvio de e-mail:", err);

      return res.status(500).json({
        message:
          err instanceof Error
            ? err.message
            : "Erro ao reenviar e-mail de agendamento.",
      });
    }
  }
);

app.get(
  "/settings/smtp",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (_req, res) => {
    const settings = await getSmtpSettings();

    return res.json({
      smtpHost: settings.smtpHost,
      smtpPort: settings.smtpPort,
      smtpUser: settings.smtpUser,
      smtpPassConfigured: Boolean(settings.smtpPass),
      smtpFrom: settings.smtpFrom,
      smtpSecure: settings.smtpSecure,
      companyAlertEmail: settings.companyAlertEmail,
    });
  }
);

app.put(
  "/settings/smtp",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    const {
      smtpHost,
      smtpPort,
      smtpUser,
      smtpPass,
      smtpFrom,
      smtpSecure,
      companyAlertEmail,
    } = req.body;

    if (!smtpHost || !smtpPort || !smtpUser || !smtpFrom || !companyAlertEmail) {
      return res.status(400).json({
        message:
          "Host, porta, usuário, remetente e e-mail da empresa são obrigatórios.",
      });
    }

    await setSetting("SMTP_HOST", smtpHost, "SMTP");
    await setSetting("SMTP_PORT", String(smtpPort), "SMTP");
    await setSetting("SMTP_USER", smtpUser, "SMTP");
    await setSetting("SMTP_FROM", smtpFrom, "SMTP");
    await setSetting("SMTP_SECURE", String(Boolean(smtpSecure)), "SMTP");
    await setSetting("COMPANY_ALERT_EMAIL", companyAlertEmail, "SMTP");

    if (smtpPass) {
      await setSetting("SMTP_PASS", smtpPass, "SMTP");
    }

    await prisma.auditLog.create({
      data: {
        userId: req.user?.id,
        userName: req.user?.name,
        userEmail: req.user?.email,
        userRole: req.user?.role,
        action: "UPDATE_SMTP_SETTINGS",
        entity: "SystemSetting",
        description: "Configurações SMTP atualizadas.",
      },
    });

    return res.json({
      message: "Configurações SMTP salvas com sucesso.",
    });
  }
);

app.post(
  "/settings/smtp/test",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    const { testEmail } = req.body;

    const settings = await getSmtpSettings();

    if (!testEmail) {
      return res.status(400).json({
        message: "Informe um e-mail para teste.",
      });
    }

    const transporter = await createTransporterFromSettings();

    if (!transporter) {
      return res.status(400).json({
        message: "SMTP não configurado corretamente.",
      });
    }

    try {
      await transporter.sendMail({
        from: settings.smtpFrom,
        to: testEmail,
        subject: "Teste SMTP — SIS Amazonika",
        html: `
          <div style="font-family: Arial, sans-serif; color:#10231b;">
            <h2 style="color:#14543f;">Teste SMTP — SIS Amazonika</h2>
            <p>Se você recebeu este e-mail, o SMTP está funcionando corretamente.</p>
            <p><strong>Remetente:</strong> ${settings.smtpFrom}</p>
          </div>
        `,
        text: "Teste SMTP — SIS Amazonika. Se você recebeu este e-mail, o SMTP está funcionando corretamente.",
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id,
          userName: req.user?.name,
          userEmail: req.user?.email,
          userRole: req.user?.role,
          action: "TEST_SMTP",
          entity: "SystemSetting",
          description: `Teste SMTP enviado para ${testEmail}.`,
        },
      });

      return res.json({
        message: "E-mail de teste enviado com sucesso.",
      });
    } catch (err) {
      console.error(err);

      return res.status(500).json({
        message:
          "Erro ao enviar e-mail de teste. Verifique host, porta, usuário, senha e segurança.",
      });
    }
  }
);

app.get(
  "/settings/company",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req, res) => {
    try {
      const settings = await getCompanySettings();

      return res.json(settings);
    } catch (error) {
      console.error("Erro ao carregar dados da empresa:", error);

      return res.status(500).json({
        message: "Erro ao carregar dados da empresa.",
      });
    }
  }
);

app.put(
  "/settings/company",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req, res) => {
    try {
      const settings = await saveCompanySettings(req.body);

      const authUser = (req as any).user;

      await prisma.auditLog.create({
        data: {
          userId: authUser?.id || null,
          userName: authUser?.name || null,
          userEmail: authUser?.email || null,
          action: "UPDATE_COMPANY_SETTINGS",
          entity: "SystemSetting",
          entityId: "COMPANY",
          description: "Dados institucionais da empresa atualizados.",
          metadata: JSON.stringify({
            updatedFields: Object.keys(req.body || {}),
          }),
        },
      });

      return res.json({
        message: "Dados da empresa atualizados com sucesso.",
        settings,
      });
    } catch (error) {
      console.error("Erro ao salvar dados da empresa:", error);

      return res.status(500).json({
        message: "Erro ao salvar dados da empresa.",
      });
    }
  }
);

app.get(
  "/fixed-costs",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (_req, res) => {
    const costs = await prisma.fixedCost.findMany({
      orderBy: { createdAt: "desc" },
    });

    return res.json(costs);
  }
);

app.post(
  "/fixed-costs",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    const { description, category, amount, dueDay, recurrence, notes } = req.body;

    if (!description || !amount) {
      return res.status(400).json({
        message: "Descrição e valor são obrigatórios.",
      });
    }

    const cost = await prisma.fixedCost.create({
      data: {
        description,
        category,
        amount: legacyReaisFromCents(
          reaisInputToCents(amount, "Valor do custo fixo"),
          "integer-reais"
        ),
        amountCents: reaisInputToCents(amount, "Valor do custo fixo"),
        dueDay: dueDay ? Number(dueDay) : null,
        recurrence: recurrence || "MENSAL",
        notes,
        active: true,
      },
    });

    return res.status(201).json(cost);
  }
);

app.post("/public-requests", async (req, res) => {
  const { name, phone, email, serviceTypeId, message } = req.body;

  if (!name) {
    return res.status(400).json({ message: "Nome é obrigatório." });
  }

  const request = await prisma.publicRequest.create({
    data: {
      name,
      phone,
      email,
      serviceTypeId: serviceTypeId ? Number(serviceTypeId) : null,
      message,
    },
  });

  return res.status(201).json(request);
});

app.get(
  "/public-requests",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (_req, res) => {
    const requests = await prisma.publicRequest.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        serviceType: true,
      },
    });

    return res.json(requests);
  }
);

app.get(
  "/dashboard",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (_req, res) => {
    try {
      const [
        protocolsCount,
        appointmentsCount,
        clientsCount,
        recentProtocols,
      ] = await Promise.all([
        prisma.protocol.count(),

        prisma.appointment.count(),

        prisma.client.count(),

        prisma.protocol.findMany({
          orderBy: {
            createdAt: "desc",
          },
          take: 6,
          include: {
            client: true,
            serviceType: true,
          },
        }),
      ]);

      return res.json({
        protocolsCount,
        appointmentsCount,
        clientsCount,
        recentProtocols,
      });
    } catch (error) {
      console.error("Erro ao carregar dashboard:", error);

      return res.status(500).json({
        message: "Erro ao carregar dashboard.",
      });
    }
  }
);

app.get("/company-settings", async (_req, res) => {
  const settings = await prisma.companySettings.findFirst({
    where: { id: 1 },
  });

  return res.json(settings);
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(error);

  return res.status(500).json({
    message: "Erro interno do servidor.",
  });
});

// ------------------------------------------------------
// GESTÃO / CAIXA / PRÓ-LABORE DOS GESTORES
// ------------------------------------------------------

function getManagementMonth(req: any) {
  const rawMonth = String(req.query.month || req.body?.competenceMonth || "").trim();

  if (/^\d{4}-\d{2}$/.test(rawMonth)) {
    return rawMonth;
  }

  return new Date().toISOString().slice(0, 7);
}

function sumConfirmedHistoricalMoney(
  items: Array<{ amount?: number | null; amountCents?: number | null }>,
  label: string,
) {
  return sumOperationalMoney(items, {
    legacyClassification: "LEGACY_CONFIRMED",
    label,
  });
}

function percentOfCents(value: number, percent: number) {
  return applyRateCents(assertMoneyCents(value), percentToBasisPoints(percent));
}

function safePositiveCents(value: number) {
  return assertMoneyCents(Math.max(assertMoneyCents(value), 0));
}

app.get(
  "/management/pro-labore-summary",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const month = getManagementMonth(req);
      const loggedUser = req.user;

      const [
        transactions,
        fixedCosts,
        salaries,
        cashSetting,
        managers,
        advances,
      ] = await Promise.all([
        prisma.financialTransaction.findMany({
          where: {
            competenceMonth: month,
            status: {
              not: "CANCELADO",
            },
          },
          include: {
            category: true,
            protocol: {
              include: {
                client: true,
                serviceType: true,
              },
            },
          },
          orderBy: {
            dueDate: "desc",
          },
        }),

        prisma.fixedCost.findMany({
          where: {
            active: true,
          },
          include: {
            category: true,
          },
          orderBy: {
            dueDay: "asc",
          },
        }),

        prisma.employeeSalary.findMany({
          where: {
            active: true,
          },
          include: {
            category: true,
          },
          orderBy: {
            employeeName: "asc",
          },
        }),

        prisma.managementCashSetting.findUnique({
          where: {
            competenceMonth: month,
          },
        }),

        prisma.user.findMany({
          where: {
            role: "GERENTE",
            active: true,
          },
          orderBy: {
            name: "asc",
          },
        }),

        prisma.proLaboreAdvance.findMany({
          where: {
            competenceMonth: month,
          },
          include: {
            manager: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
            createdBy: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
          orderBy: {
            paidAt: "desc",
          },
        }),
      ]);

      const entradasRecebidas = transactions.filter(
        (item) => (item.type === "ENTRADA" || item.type === "PARCELA") && item.status === "PAGO"
      );

      const saidasLancadas = transactions.filter(
        (item) => item.type === "SAIDA" && item.status !== "CANCELADO"
      );

      // Todos os agregados abaixo passam a operar em centavos.
      const faturamentoMensalCents = sumConfirmedHistoricalMoney(
        entradasRecebidas,
        "Faturamento recebido"
      );
      const custosFixosCents = sumConfirmedHistoricalMoney(fixedCosts, "Custo fixo");
      const salariosFuncionariosCents = sumConfirmedHistoricalMoney(salaries, "Salário");
      const saidasProjetadasCents = sumConfirmedHistoricalMoney(
        saidasLancadas,
        "Saída projetada"
      );
      const adiantamentosTotaisCents = sumConfirmedHistoricalMoney(
        advances,
        "Adiantamento de pró-labore"
      );

      const liquidoAntesCaixaCents = assertMoneyCents(
        faturamentoMensalCents - custosFixosCents - salariosFuncionariosCents -
        saidasProjetadasCents - adiantamentosTotaisCents
      );

      const cashPercent = cashSetting?.cashPercent ?? 10;
      const caixaEmpresaCents = percentOfCents(
        safePositiveCents(liquidoAntesCaixaCents),
        cashPercent
      );

      const liquidoDistribuivelCents = safePositiveCents(
        liquidoAntesCaixaCents - caixaEmpresaCents
      );

      const managersCount = managers.length;
      const proLaboreAllocation = allocateProLabore(liquidoDistribuivelCents, managers);
      const proLaboreIndividualCents = proLaboreAllocation.uniformShareCents;

      const formattedAdvances = advances.map((advance) => ({
        id: advance.id,
        managerUserId: advance.managerUserId,
        managerName: advance.manager?.name || "-",
        managerEmail: advance.manager?.email || "-",
        amountCents: confirmedHistoricalAmountCents(advance, "Adiantamento de pró-labore"),
        // LEGACY: reais derivados para o frontend atual.
        amount: legacyDecimalReais(
          confirmedHistoricalAmountCents(advance, "Adiantamento de pró-labore")
        ),
        paidAt: advance.paidAt,
        description: advance.description,
        notes: advance.notes,
        createdBy: advance.createdBy,
      }));

      const managersSummary = managers.map((manager) => {
        const managerProLaboreCents = proLaboreAllocation.shares.get(manager.id) ?? 0;
        const managerAdvances = advances.filter(
          (advance) => advance.managerUserId === manager.id
        );

        const totalAdvancesCents = sumConfirmedHistoricalMoney(
          managerAdvances,
          "Adiantamento do gestor"
        );
        const saldoReceberCents = safePositiveCents(
          managerProLaboreCents - totalAdvancesCents
        );

        return {
          id: manager.id,
          name: manager.name,
          email: manager.email,
          proLaboreCents: managerProLaboreCents,
          proLaboreBrutoCents: managerProLaboreCents,
          advancesCents: totalAdvancesCents,
          adiantamentosCents: totalAdvancesCents,
          saldoReceberCents,
          proLaboreLiquidoCents: saldoReceberCents,
          // LEGACY: reais derivados para o frontend atual.
          proLabore: legacyDecimalReais(managerProLaboreCents),
          proLaboreBruto: legacyDecimalReais(managerProLaboreCents),
          advances: legacyDecimalReais(totalAdvancesCents),
          adiantamentos: legacyDecimalReais(totalAdvancesCents),
          saldoReceber: legacyDecimalReais(saldoReceberCents),
          proLaboreLiquido: legacyDecimalReais(saldoReceberCents),
        };
      });

const currentManager =
  loggedUser?.role === "GERENTE"
    ? managersSummary.find((manager) => manager.id === Number(loggedUser?.id)) ||
      null
    : null;

      const myAdvances = advances
        .filter((advance) => advance.managerUserId === Number(loggedUser?.id))
        .map((advance) => ({
          id: advance.id,
          managerUserId: advance.managerUserId,
          competenceMonth: advance.competenceMonth,
          amountCents: confirmedHistoricalAmountCents(advance, "Meu adiantamento"),
          amount: legacyDecimalReais(
            confirmedHistoricalAmountCents(advance, "Meu adiantamento")
          ),
          paidAt: advance.paidAt,
          description: advance.description || "Adiantamento de pró-labore",
          notes: advance.notes,
          manager: advance.manager,
          createdBy: advance.createdBy,
        }));

      const meuAdiantamentoCents = currentManager?.advancesCents || 0;
      const meuProLaboreLiquidoCents = currentManager?.saldoReceberCents || 0;

      const cashExtract = [
        {
          label: "Faturamento mensal recebido",
          type: "ENTRADA",
          amountCents: faturamentoMensalCents,
          valueCents: faturamentoMensalCents,
          amount: legacyDecimalReais(faturamentoMensalCents),
          value: legacyDecimalReais(faturamentoMensalCents),
          description: "Entradas pagas registradas no mês.",
        },
        {
          label: "Custos fixos ativos",
          type: "SAIDA",
          amountCents: custosFixosCents,
          valueCents: custosFixosCents,
          amount: legacyDecimalReais(custosFixosCents),
          value: legacyDecimalReais(custosFixosCents),
          description: "Custos fixos mensais ativos.",
        },
        {
          label: "Salários de funcionários",
          type: "SAIDA",
          amountCents: salariosFuncionariosCents,
          valueCents: salariosFuncionariosCents,
          amount: legacyDecimalReais(salariosFuncionariosCents),
          value: legacyDecimalReais(salariosFuncionariosCents),
          description: "Folha salarial ativa cadastrada.",
        },
        {
          label: "Saídas projetadas/lançadas",
          type: "SAIDA",
          amountCents: saidasProjetadasCents,
          valueCents: saidasProjetadasCents,
          amount: legacyDecimalReais(saidasProjetadasCents),
          value: legacyDecimalReais(saidasProjetadasCents),
          description: "Saídas financeiras cadastradas no mês.",
        },
        {
          label: "Adiantamentos de pró-labore",
          type: "SAIDA",
          amountCents: adiantamentosTotaisCents,
          valueCents: adiantamentosTotaisCents,
          amount: legacyDecimalReais(adiantamentosTotaisCents),
          value: legacyDecimalReais(adiantamentosTotaisCents),
          description: "Adiantamentos pagos aos gestores no mês.",
        },
        {
          label: "Líquido antes do caixa",
          type: "RESULTADO",
          amountCents: liquidoAntesCaixaCents,
          valueCents: liquidoAntesCaixaCents,
          amount: legacyDecimalReais(liquidoAntesCaixaCents),
          value: legacyDecimalReais(liquidoAntesCaixaCents),
          description: "Resultado antes da reserva de caixa da empresa.",
        },
        {
          label: `Reserva de caixa da empresa (${cashPercent}%)`,
          type: "RESULTADO",
          amountCents: caixaEmpresaCents,
          valueCents: caixaEmpresaCents,
          amount: legacyDecimalReais(caixaEmpresaCents),
          value: legacyDecimalReais(caixaEmpresaCents),
          description: "Percentual reservado sobre o líquido mensal.",
        },
        {
          label: "Líquido distribuível aos gestores",
          type: "RESULTADO",
          amountCents: liquidoDistribuivelCents,
          valueCents: liquidoDistribuivelCents,
          amount: legacyDecimalReais(liquidoDistribuivelCents),
          value: legacyDecimalReais(liquidoDistribuivelCents),
          description: "Valor final disponível para divisão entre gestores.",
        },
      ];

      const proLaboreExtract = [
        {
          label: "Líquido distribuível aos gestores",
          type: "RESULTADO",
          amountCents: liquidoDistribuivelCents,
          valueCents: liquidoDistribuivelCents,
          amount: legacyDecimalReais(liquidoDistribuivelCents),
          value: legacyDecimalReais(liquidoDistribuivelCents),
          description: "Valor após reserva de caixa da empresa.",
        },
        {
          label: "Gestores ativos",
          type: "INFO",
          amount: managersCount,
          value: managersCount,
          description: "Quantidade considerada na divisão.",
        },
        {
          label: "Pró-labore individual bruto",
          type: "PRO_LABORE",
          amountCents: proLaboreIndividualCents,
          valueCents: proLaboreIndividualCents,
          amount: proLaboreIndividualCents == null ? null : legacyDecimalReais(proLaboreIndividualCents),
          value: proLaboreIndividualCents == null ? null : legacyDecimalReais(proLaboreIndividualCents),
          description: proLaboreIndividualCents == null
            ? "As cotas individuais diferem por centavos; consulte o extrato por gestor."
            : "Valor bruto previsto para cada gestor.",
        },
        {
          label: "Meus adiantamentos",
          type: "SAIDA",
          amountCents: meuAdiantamentoCents,
          valueCents: meuAdiantamentoCents,
          amount: legacyDecimalReais(meuAdiantamentoCents),
          value: legacyDecimalReais(meuAdiantamentoCents),
          description: "Valores antecipados ao gestor logado.",
        },
        {
          label: "Meu pró-labore líquido",
          type: "RESULTADO",
          amountCents: meuProLaboreLiquidoCents,
          valueCents: meuProLaboreLiquidoCents,
          amount: legacyDecimalReais(meuProLaboreLiquidoCents),
          value: legacyDecimalReais(meuProLaboreLiquidoCents),
          description: "Saldo previsto após desconto dos adiantamentos.",
        },
      ];

      return res.json({
        month,
        competenceMonth: month,

        cashPercent,
        managersCount,
        gestoresAtivos: managersCount,

        faturamentoMensalCents,
        custosFixosCents,
        salariosFuncionariosCents,
        saidasProjetadasCents,
        saidasLancadasCents: saidasProjetadasCents,
        adiantamentosTotaisCents,
        adiantamentosProLaboreCents: adiantamentosTotaisCents,
        liquidoAntesCaixaCents,
        caixaEmpresaCents,
        liquidoDistribuivelCents,
        proLaboreIndividualCents,
        proLaboreBrutoPorGestorCents: proLaboreIndividualCents,
        meuAdiantamentoCents,
        meuProLaboreLiquidoCents,

        // LEGACY: reais derivados na fronteira para compatibilidade temporária.
        faturamentoMensal: legacyDecimalReais(faturamentoMensalCents),
        custosFixos: legacyDecimalReais(custosFixosCents),
        salariosFuncionarios: legacyDecimalReais(salariosFuncionariosCents),
        saidasProjetadas: legacyDecimalReais(saidasProjetadasCents),
        saidasLancadas: legacyDecimalReais(saidasProjetadasCents),
        adiantamentosTotais: legacyDecimalReais(adiantamentosTotaisCents),
        adiantamentosProLabore: legacyDecimalReais(adiantamentosTotaisCents),
        liquidoAntesCaixa: legacyDecimalReais(liquidoAntesCaixaCents),
        caixaEmpresa: legacyDecimalReais(caixaEmpresaCents),
        liquidoDistribuivel: legacyDecimalReais(liquidoDistribuivelCents),
        proLaboreIndividual: proLaboreIndividualCents == null ? null : legacyDecimalReais(proLaboreIndividualCents),
        proLaboreBrutoPorGestor: proLaboreIndividualCents == null ? null : legacyDecimalReais(proLaboreIndividualCents),
        meuAdiantamento: legacyDecimalReais(meuAdiantamentoCents),
        meuProLaboreLiquido: legacyDecimalReais(meuProLaboreLiquidoCents),

        currentManager,
        managers: managersSummary,

        advances: formattedAdvances,
        myAdvances,

        cashExtract,
        proLaboreExtract,
      });
    } catch (error) {
      console.error("Erro ao carregar resumo de caixa e pró-labore:", error);

      return res.status(500).json({
        message: "Erro ao carregar resumo de caixa e pró-labore.",
      });
    }
  }
);



app.get(
  "/management/cash-setting",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const month = getManagementMonth(req);

      const setting = await prisma.managementCashSetting.findUnique({
        where: {
          competenceMonth: month,
        },
      });

      return res.json({
        competenceMonth: month,
        cashPercent: setting?.cashPercent ?? 10,
        notes: setting?.notes || "",
      });
    } catch (error) {
      console.error("Erro ao carregar percentual de caixa:", error);

      return res.status(500).json({
        message: "Erro ao carregar percentual de caixa.",
      });
    }
  }
);

app.put(
  "/management/cash-setting",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const competenceMonth =
        req.body.competenceMonth || new Date().toISOString().slice(0, 7);

      const cashPercent = Number(req.body.cashPercent);

      if (
        Number.isNaN(cashPercent) ||
        cashPercent < 0 ||
        cashPercent > 100
      ) {
        return res.status(400).json({
          message: "Percentual de caixa deve estar entre 0 e 100.",
        });
      }

      const setting = await prisma.managementCashSetting.upsert({
        where: {
          competenceMonth,
        },
        update: {
          cashPercent,
          notes: req.body.notes || null,
          createdById: req.user?.id || null,
        },
        create: {
          competenceMonth,
          cashPercent,
          notes: req.body.notes || null,
          createdById: req.user?.id || null,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "UPDATE_MANAGEMENT_CASH_SETTING",
          entity: "ManagementCashSetting",
          entityId: String(setting.id),
          description: `Percentual de caixa atualizado para ${cashPercent}% no mês ${competenceMonth}.`,
          ipAddress: req.ip,
        },
      });

      return res.json(setting);
    } catch (error) {
      console.error("Erro ao salvar percentual de caixa:", error);

      return res.status(500).json({
        message: "Erro ao salvar percentual de caixa.",
      });
    }
  }
);

app.get(
  "/management/pro-labore-advances",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const month = getManagementMonth(req);

      const advances = await prisma.proLaboreAdvance.findMany({
        where: {
          competenceMonth: month,
        },
        include: {
          manager: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
          createdBy: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
        orderBy: {
          paidAt: "desc",
        },
      });

      return res.json(advances);
    } catch (error) {
      console.error("Erro ao carregar adiantamentos:", error);

      return res.status(500).json({
        message: "Erro ao carregar adiantamentos de pró-labore.",
      });
    }
  }
);

app.post(
  "/management/pro-labore-advances",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const {
        managerUserId,
        competenceMonth,
        amount,
        paidAt,
        description,
        notes,
      } = req.body;

      if (!managerUserId || !competenceMonth || amount === undefined || amount === null) {
        return res.status(400).json({
          message: "Gestor, mês de competência e valor são obrigatórios.",
        });
      }

      const manager = await prisma.user.findFirst({
        where: {
          id: Number(managerUserId),
          role: "GERENTE",
          active: true,
        },
      });

      if (!manager) {
        return res.status(404).json({
          message: "Gestor não encontrado ou inativo.",
        });
      }

      const advance = await prisma.proLaboreAdvance.create({
        data: {
          managerUserId: Number(managerUserId),
          competenceMonth,
          amount: legacyReaisFromCents(
            reaisInputToCents(amount, "Valor do adiantamento"),
            "integer-reais"
          ),
          amountCents: reaisInputToCents(amount, "Valor do adiantamento"),
          paidAt: paidAt ? new Date(paidAt) : new Date(),
          description: description || "Adiantamento de pró-labore",
          notes: notes || null,
          createdById: req.user?.id || null,
        },
        include: {
          manager: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
          createdBy: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "CREATE_PRO_LABORE_ADVANCE",
          entity: "ProLaboreAdvance",
          entityId: String(advance.id),
          description: `Adiantamento de pró-labore registrado para ${advance.manager.name}.`,
          ipAddress: req.ip,
        },
      });

      return res.status(201).json(advance);
    } catch (error) {
      console.error("Erro ao registrar adiantamento:", error);

      return res.status(500).json({
        message: "Erro ao registrar adiantamento de pró-labore.",
      });
    }
  }
);
app.put(
  "/management/pro-labore-advances/:id",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID do adiantamento inválido.",
        });
      }

      const existing = await prisma.proLaboreAdvance.findUnique({
        where: { id },
      });

      if (!existing) {
        return res.status(404).json({
          message: "Adiantamento de pró-labore não encontrado.",
        });
      }

      const {
        managerUserId,
        competenceMonth,
        amount,
        paidAt,
        description,
        notes,
      } = req.body;

      if (!managerUserId || !competenceMonth || amount === undefined || amount === null) {
        return res.status(400).json({
          message: "Gestor, mês de competência e valor são obrigatórios.",
        });
      }

      const manager = await prisma.user.findFirst({
        where: {
          id: Number(managerUserId),
          role: "GERENTE",
          active: true,
        },
      });

      if (!manager) {
        return res.status(404).json({
          message: "Gestor não encontrado ou inativo.",
        });
      }

      const advance = await prisma.proLaboreAdvance.update({
        where: { id },
        data: {
          managerUserId: Number(managerUserId),
          competenceMonth,
          amount: legacyReaisFromCents(
            reaisInputToCents(amount, "Valor do adiantamento"),
            "integer-reais"
          ),
          amountCents: reaisInputToCents(amount, "Valor do adiantamento"),
          paidAt: paidAt ? new Date(paidAt) : existing.paidAt,
          description: description || "Adiantamento de pró-labore",
          notes: notes || null,
        },
        include: {
          manager: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
          createdBy: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "UPDATE_PRO_LABORE_ADVANCE",
          entity: "ProLaboreAdvance",
          entityId: String(advance.id),
          description: `Adiantamento de pró-labore atualizado para ${advance.manager.name}.`,
          ipAddress: req.ip,
        },
      });

      return res.json(advance);
    } catch (error) {
      console.error("Erro ao atualizar adiantamento:", error);

      return res.status(500).json({
        message: "Erro ao atualizar adiantamento de pró-labore.",
      });
    }
  }
);

app.delete(
  "/management/pro-labore-advances/:id",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID do adiantamento inválido.",
        });
      }

      const advance = await prisma.proLaboreAdvance.findUnique({
        where: { id },
        include: {
          manager: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      });

      if (!advance) {
        return res.status(404).json({
          message: "Adiantamento de pró-labore não encontrado.",
        });
      }

      await prisma.proLaboreAdvance.delete({
        where: { id },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "DELETE_PRO_LABORE_ADVANCE",
          entity: "ProLaboreAdvance",
          entityId: String(id),
          description: `Adiantamento de pró-labore excluído: ${advance.description || "Sem descrição"} - ${advance.manager.name}.`,
          ipAddress: req.ip,
        },
      });

      return res.status(204).send();
    } catch (error) {
      console.error("Erro ao excluir adiantamento:", error);

      return res.status(500).json({
        message: "Erro ao excluir adiantamento de pró-labore.",
      });
    }
  }
);


type ProposalPaymentScheduleInput = {
  type?: "ENTRADA" | "PARCELA";
  installmentNumber?: number | null;
  totalInstallments?: number | null;
  amount?: number;
  amountCents?: number;
  dueDate?: string;
};

function normalizeProposalPaymentSchedule(
  input: unknown,
  totalAmountCents: number,
  paymentMode: string
) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error(
      "Informe o cronograma financeiro completo da proposta."
    );
  }

  const rows = input as ProposalPaymentScheduleInput[];

  const normalized = rows.map((row, index) => {
    const type: ProposalPaymentScheduleType | null =
      row?.type === "ENTRADA"
        ? ProposalPaymentScheduleType.ENTRADA
        : row?.type === "PARCELA"
        ? ProposalPaymentScheduleType.PARCELA
        : null;

    if (!type) {
      throw new Error(
        `Tipo inválido na etapa financeira ${index + 1}.`
      );
    }

    const amountCents = row?.amountCents !== null && row?.amountCents !== undefined
      ? requireCanonicalCents(
          row.amountCents,
          `Valor da etapa financeira ${index + 1}`
        )
      : reaisInputToCents(
          row?.amount,
          `Valor legado da etapa financeira ${index + 1}`
        );

    if (amountCents <= 0) {
      throw new Error(
        `Valor inválido na etapa financeira ${index + 1}.`
      );
    }

    if (!row?.dueDate) {
      throw new Error(
        `Informe o vencimento da etapa financeira ${index + 1}.`
      );
    }

    const dueDate = new Date(`${String(row.dueDate).slice(0, 10)}T12:00:00.000Z`);

    if (Number.isNaN(dueDate.getTime())) {
      throw new Error(
        `Vencimento inválido na etapa financeira ${index + 1}.`
      );
    }

    const installmentNumber =
      type === "ENTRADA"
        ? 0
        : Number(row?.installmentNumber);

    if (
      !Number.isInteger(installmentNumber) ||
      installmentNumber < 0
    ) {
      throw new Error(
        `Número inválido na etapa financeira ${index + 1}.`
      );
    }

    const totalInstallments =
      row?.totalInstallments === null ||
      row?.totalInstallments === undefined
        ? null
        : Number(row.totalInstallments);

    if (
      totalInstallments !== null &&
      (
        !Number.isInteger(totalInstallments) ||
        totalInstallments < 0
      )
    ) {
      throw new Error(
        `Quantidade total de parcelas inválida na etapa financeira ${index + 1}.`
      );
    }

    return {
      type,
      installmentNumber,
      totalInstallments,
      amountCents,
      dueDate,
    };
  });

  const entries =
    normalized.filter(
      (row) => row.type === "ENTRADA"
    );

  const installments =
    normalized
      .filter(
        (row) => row.type === "PARCELA"
      )
      .sort(
        (a, b) =>
          Number(a.installmentNumber) -
          Number(b.installmentNumber)
      );

  if (entries.length > 1) {
    throw new Error(
      "O cronograma financeiro pode possuir somente uma entrada."
    );
  }

  if (
    paymentMode === "ENTRADA_PARCELAS" &&
    entries.length !== 1
  ) {
    throw new Error(
      "Pagamento com entrada + parcelas exige uma entrada."
    );
  }

  if (
    paymentMode === "ENTRADA_PARCELAS" &&
    installments.length === 0
  ) {
    throw new Error(
      "Pagamento com entrada + parcelas exige pelo menos uma parcela futura."
    );
  }

  if (
    paymentMode === "PARCELADO" &&
    entries.length > 0
  ) {
    throw new Error(
      "Pagamento parcelado sem entrada não deve possuir etapa do tipo entrada."
    );
  }

  if (
    paymentMode === "PARCELADO" &&
    installments.length === 0
  ) {
    throw new Error(
      "Pagamento parcelado exige pelo menos uma parcela."
    );
  }

  if (
    paymentMode === "A_VISTA" &&
    (
      normalized.length !== 1 ||
      entries.length !== 1
    )
  ) {
    throw new Error(
      "Pagamento à vista deve possuir uma única etapa financeira."
    );
  }

  for (let i = 0; i < installments.length; i += 1) {
    const expected = i + 1;

    if (
      installments[i].installmentNumber !==
      expected
    ) {
      throw new Error(
        `As parcelas devem ser numeradas sequencialmente de 1 a ${installments.length}.`
      );
    }
  }

  const installmentCount =
    installments.length;

  for (const installment of installments) {
    if (
      installment.totalInstallments !== null &&
      installment.totalInstallments !==
        installmentCount
    ) {
      throw new Error(
        "A quantidade total informada nas parcelas não confere com o cronograma."
      );
    }
  }

  const totalScheduleCents = sumCents(normalized.map(row => row.amountCents));

  const proposalTotalCents =
    assertPrismaIntCents(totalAmountCents);

  if (
    totalScheduleCents !==
    proposalTotalCents
  ) {
    throw new Error(
      `O cronograma financeiro soma ${formatCurrencyBRFromCents(
        totalScheduleCents,
        "Total do cronograma"
      )}, mas o valor total da proposta é ${formatCurrencyBRFromCents(
        proposalTotalCents,
        "Valor total da proposta"
      )}.`
    );
  }

  return {
    normalized,
    entryAmountCents:
      entries.length > 0
        ? entries[0].amountCents
        : 0,
    installmentQty:
      installmentCount,
    installmentAmountCents:
      installmentCount > 0 &&
      installments.every(
        (row) =>
          row.amountCents ===
          installments[0].amountCents
      )
        ? installments[0].amountCents
        : null,
  };
}

// ------------------------------------------------------
// PROPOSTAS COMERCIAIS
// ------------------------------------------------------

app.get(
  "/proposals",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const protocolId = req.query.protocolId
        ? Number(req.query.protocolId)
        : null;

      const proposals = await prisma.proposal.findMany({
        where: protocolId ? { protocolId } : undefined,
        orderBy: {
          createdAt: "desc",
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          createdBy: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
          items: {
            orderBy: {
              sortOrder: "asc",
            },
          },

          paymentSchedule: {
            orderBy: [
              {
                dueDate: "asc",
              },
              {
                installmentNumber: "asc",
              },
            ],
          },
        },
      });

      return res.json(proposals);
    } catch (error) {
      console.error("Erro ao listar propostas:", error);

      return res.status(500).json({
        message: "Erro ao listar propostas.",
      });
    }
  }
);

app.put(
  "/proposals/:id",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID da proposta inválido.",
        });
      }

      const existing = await prisma.proposal.findUnique({
        where: {
          id,
        },
        include: {
          items: true,
          paymentSchedule: true,
          protocol: true,
          client: true,
        },
      });

      if (!existing) {
        return res.status(404).json({
          message: "Proposta não encontrada.",
        });
      }

      if (
        existing.status !== "RASCUNHO" &&
        existing.status !== "AJUSTE_SOLICITADO"
      ) {
        return res.status(400).json({
          message:
            "Somente propostas em rascunho ou com ajuste solicitado podem ser editadas.",
        });
      }

      const {
        title,
        description,
        technicalScope,
        paymentMode,
        paymentSchedule,
        executionDays,
        validUntil,
        clientMessage,
        internalNotes,
        items,
      } = req.body;

      if (!title || !String(title).trim()) {
        return res.status(400).json({
          message: "Título da proposta é obrigatório.",
        });
      }

      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({
          message: "Inclua pelo menos um item na proposta.",
        });
      }

      const {
        normalizedItems,
        totalAmount,
        totalAmountCents,
      } = calculateProposalTotals(
        items
      );

      if (totalAmountCents <= 0) {
        return res.status(400).json({
          message:
            "O valor total da proposta deve ser maior que zero.",
        });
      }

      const paymentModeValue =
        paymentMode ||
        existing.paymentMode ||
        "ENTRADA_PARCELAS";

      let normalizedScheduleResult:
        ReturnType<
          typeof normalizeProposalPaymentSchedule
        >;

      try {
        normalizedScheduleResult =
          normalizeProposalPaymentSchedule(
            paymentSchedule,
            totalAmountCents,
            paymentModeValue
          );
      } catch (scheduleError: any) {
        return res.status(400).json({
          message:
            scheduleError?.message ||
            "Cronograma financeiro inválido.",
        });
      }

      /*
       * Os campos abaixo permanecem sincronizados
       * por compatibilidade com o fluxo antigo.
       *
       * A fonte oficial do detalhamento financeiro,
       * entretanto, passa a ser ProposalPaymentSchedule.
       */
      const scheduleEntryAmount =
        normalizedScheduleResult.entryAmountCents;

      const scheduleInstallmentQty =
        normalizedScheduleResult.installmentQty;

      const scheduleInstallmentAmount =
        normalizedScheduleResult.installmentAmountCents;

      /*
       * Nested writes do Prisma:
       *
       * - remove itens antigos;
       * - recria itens;
       * - remove cronograma antigo;
       * - recria cronograma;
       * - atualiza cabeçalho;
       *
       * Tudo pertence à mesma operação de atualização
       * da Proposal, evitando proposta parcialmente salva.
       */
      const proposal =
        await prisma.proposal.update({
          where: {
            id,
          },

          data: {
            title:
              String(title).trim(),

            description:
              description || null,

            technicalScope:
              technicalScope || null,

            paymentMode:
              paymentModeValue,

            totalAmount,
            totalAmountCents,

            entryAmount:
              legacyReaisFromCents(scheduleEntryAmount, "integer-reais"),
            entryAmountCents:
              scheduleEntryAmount,

            installmentQty:
              scheduleInstallmentQty,

            installmentAmount:
              scheduleInstallmentAmount === null
                ? null
                : legacyReaisFromCents(
                    scheduleInstallmentAmount,
                    "integer-reais"
                  ),
            installmentAmountCents:
              scheduleInstallmentAmount,

            executionDays:
              executionDays
                ? Number(executionDays)
                : null,

            validUntil:
              validUntil
                ? new Date(validUntil)
                : null,

            clientMessage:
              clientMessage ||
              existing.clientMessage ||
              null,

            internalNotes:
              internalNotes || null,

            items: {
              deleteMany: {},
              create:
                normalizedItems,
            },

            paymentSchedule: {
              deleteMany: {},
              create:
                normalizedScheduleResult.normalized,
            },
          },

          include: {
            client: true,

            protocol: {
              include: {
                serviceType: true,
              },
            },

            items: {
              orderBy: {
                sortOrder: "asc",
              },
            },

            paymentSchedule: {
              orderBy: [
                {
                  dueDate: "asc",
                },
                {
                  installmentNumber:
                    "asc",
                },
              ],
            },
          },
        });

      await prisma.auditLog.create({
        data: {
          userId:
            req.user?.id || null,

          userName:
            req.user?.name || null,

          userEmail:
            req.user?.email || null,

          userRole:
            req.user?.role || null,

          action:
            "UPDATE_PROPOSAL",

          entity:
            "Proposal",

          entityId:
            String(proposal.id),

          description:
            `Proposta ${proposal.proposalNumber} atualizada.`,

          ipAddress:
            req.ip,

          metadata:
            JSON.stringify({
              paymentMode:
                proposal.paymentMode,

              totalAmount:
                proposal.totalAmount,

              totalAmountCents:
                proposal.totalAmountCents,

              entryAmount:
                proposal.entryAmount,

              entryAmountCents:
                proposal.entryAmountCents,

              installmentQty:
                proposal.installmentQty,

              paymentSchedule:
                proposal.paymentSchedule.map(
                  (row) => ({
                    type:
                      row.type,

                    installmentNumber:
                      row.installmentNumber,

                    totalInstallments:
                      row.totalInstallments,

                    amountCents:
                      row.amountCents,

                    dueDate:
                      row.dueDate,
                  })
                ),
            }),
        },
      });

      if (
        existing.status ===
        "AJUSTE_SOLICITADO"
      ) {
        await createProposalHistory({
          protocolId:
            proposal.protocolId,

          proposalId:
            proposal.id,

          eventType:
            "PROPOSTA_AJUSTADA",

          title:
            `Proposta ${proposal.proposalNumber} ajustada pela equipe`,

          description:
            "A proposta foi revisada pela equipe após solicitação de ajuste do cliente.",

          senderName:
            req.user?.name || null,

          senderEmail:
            req.user?.email || null,

          createdById:
            req.user?.id || null,

          metadata: {
            proposalNumber:
              proposal.proposalNumber,

            previousTotalAmount:
              existing.totalAmount,

            previousTotalAmountCents:
              existing.totalAmountCents,

            newTotalAmount:
              proposal.totalAmount,

            newTotalAmountCents:
              proposal.totalAmountCents,

            previousEntryAmount:
              existing.entryAmount,

            previousEntryAmountCents:
              existing.entryAmountCents,

            newEntryAmount:
              proposal.entryAmount,

            newEntryAmountCents:
              proposal.entryAmountCents,

            previousClientMessage:
              existing.clientMessage ||
              null,

            currentClientMessage:
              proposal.clientMessage ||
              null,

            paymentMode:
              proposal.paymentMode,

            paymentSchedule:
              proposal.paymentSchedule.map(
                (row) => ({
                  type:
                    row.type,

                  installmentNumber:
                    row.installmentNumber,

                  totalInstallments:
                    row.totalInstallments,

                  amountCents:
                    row.amountCents,

                  dueDate:
                    row.dueDate,
                })
              ),
          },
        });
      }

      return res.json(
        proposal
      );
    } catch (error) {
      console.error(
        "Erro ao atualizar proposta:",
        error
      );

      return res.status(500).json({
        message:
          "Erro ao atualizar proposta.",
      });
    }
  }
);


app.post(
  "/proposals",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const {
        protocolId,
        title,
        description,
        technicalScope,
        paymentMode,
        entryAmount,
        entryAmountCents: requestedEntryAmountCents,
        installmentQty,
        paymentSchedule,
        executionDays,
        validUntil,
        clientMessage,
        internalNotes,
        items,
      } = req.body;

      if (!protocolId) {
        return res.status(400).json({
          message: "Protocolo é obrigatório.",
        });
      }

      if (!title) {
        return res.status(400).json({
          message: "Título da proposta é obrigatório.",
        });
      }

      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({
          message: "Inclua pelo menos um item na proposta.",
        });
      }

      const protocol = await prisma.protocol.findUnique({
        where: {
          id: Number(protocolId),
        },
        include: {
          client: true,
          serviceType: true,
        },
      });

      if (!protocol) {
        return res.status(404).json({
          message: "Protocolo não encontrado.",
        });
      }

      const {
        normalizedItems,
        totalAmount,
        totalAmountCents,
      } = calculateProposalTotals(items);

const finalEntryAmountCents =
  paymentMode === "A_VISTA"
    ? totalAmountCents
    : requestedEntryAmountCents !== undefined && requestedEntryAmountCents !== null
    ? requireCanonicalCents(requestedEntryAmountCents, "Valor da entrada")
    : entryAmount !== undefined && entryAmount !== null && entryAmount !== ""
    ? reaisInputToCents(entryAmount, "Valor legado da entrada")
    : applyRateCents(totalAmountCents, 3000);

if (finalEntryAmountCents < 0) {
  return res.status(400).json({
    message: "O valor da entrada não pode ser negativo.",
  });
}

if (finalEntryAmountCents > totalAmountCents) {
  return res.status(400).json({
    message:
      "O valor da entrada não pode ser maior que o valor total da proposta.",
  });
}

const finalInstallmentQty =
  installmentQty !== undefined &&
  installmentQty !== null &&
  installmentQty !== ""
    ? Number(installmentQty)
    : null;

if (finalInstallmentQty !== null && finalInstallmentQty < 0) {
  return res.status(400).json({
    message: "A quantidade de parcelas não pode ser negativa.",
  });
}

if (
  paymentMode === "ENTRADA_PARCELAS" &&
  (!finalInstallmentQty || finalInstallmentQty <= 0)
) {
  return res.status(400).json({
    message:
      "Informe a quantidade de parcelas para pagamento com entrada + parcelas.",
  });
}

      const normalizedScheduleResult =
        normalizeProposalPaymentSchedule(
          paymentSchedule,
          totalAmountCents,
          paymentMode || "ENTRADA_PARCELAS"
        );

      const scheduleEntryAmount =
        normalizedScheduleResult.entryAmountCents;

      const scheduleInstallmentQty =
        normalizedScheduleResult.installmentQty;

      const scheduleInstallmentAmount =
        normalizedScheduleResult.installmentAmountCents;

      const proposalNumber = await generateProposalNumber();

      const proposal = await prisma.proposal.create({
        data: {
          proposalNumber,
          protocolId: protocol.id,
          clientId: protocol.clientId,
          createdById: req.user?.id || null,

          title: String(title).trim(),
          description: description || null,
          technicalScope: technicalScope || null,

          paymentMode: paymentMode || "ENTRADA_PARCELAS",

          totalAmount,
          totalAmountCents,
          entryAmount: legacyReaisFromCents(
            scheduleEntryAmount,
            "integer-reais"
          ),
          entryAmountCents: scheduleEntryAmount,
          installmentQty: scheduleInstallmentQty,
          installmentAmount:
            scheduleInstallmentAmount === null
              ? null
              : legacyReaisFromCents(
                  scheduleInstallmentAmount,
                  "integer-reais"
                ),
          installmentAmountCents: scheduleInstallmentAmount,

          executionDays: executionDays ? Number(executionDays) : null,
          validUntil: validUntil ? new Date(validUntil) : null,

          clientMessage: clientMessage || null,
          internalNotes: internalNotes || null,

          publicToken: generatePublicToken(),

          rawSnapshot: JSON.stringify({
            protocolNumber: protocol.protocolNumber,
            clientName: protocol.client.name,
            serviceName: protocol.serviceType.name,
            createdAt: new Date().toISOString(),
          }),

          items: {
            create: normalizedItems,
          },

          paymentSchedule: {
            create: normalizedScheduleResult.normalized,
          },
        },
        include: {
          client: true,
          protocol: true,
          items: {
            orderBy: {
              sortOrder: "asc",
            },
          },

          paymentSchedule: {
            orderBy: {
              installmentNumber: "asc",
            },
          },
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "CREATE_PROPOSAL",
          entity: "Proposal",
          entityId: String(proposal.id),
          description: `Proposta ${proposal.proposalNumber} criada para o protocolo ${protocol.protocolNumber}.`,
          ipAddress: req.ip,
        },
      });

      await createProposalHistory({
  protocolId: proposal.protocolId,
  proposalId: proposal.id,
  eventType: "PROPOSTA_GERADA",
  title: `Proposta ${proposal.proposalNumber} gerada`,
  description: "A proposta comercial foi criada pela equipe interna.",
  senderName: req.user?.name || null,
  senderEmail: req.user?.email || null,
  createdById: req.user?.id || null,
  metadata: {
    proposalNumber: proposal.proposalNumber,
    totalAmount: proposal.totalAmount,
    totalAmountCents: proposal.totalAmountCents,
    entryAmount: proposal.entryAmount,
    entryAmountCents: proposal.entryAmountCents,
    paymentMode: proposal.paymentMode,
  },
});

      return res.status(201).json(proposal);
    } catch (error) {
      console.error("Erro ao criar proposta:", error);

      return res.status(500).json({
        message: "Erro ao criar proposta.",
      });
    }
  }
);

app.post(
  "/proposals/:id/send",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID da proposta inválido.",
        });
      }

      const proposal = await prisma.proposal.findUnique({
        where: { id },
        include: {
          client: true,
          protocol: true,
          items: true,
        },
      });

      if (!proposal) {
        return res.status(404).json({
          message: "Proposta não encontrada.",
        });
      }

      if (
        proposal.status !== "RASCUNHO" &&
        proposal.status !== "AJUSTE_SOLICITADO" &&
        proposal.status !== "ENVIADA"
      ) {
        return res.status(400).json({
          message: "Esta proposta não pode ser marcada como enviada.",
        });
      }

      const updated = await prisma.proposal.update({
        where: { id },
        data: {
          status: "ENVIADA",
          sentAt: proposal.sentAt || new Date(),
        },
        include: {
          client: true,
          protocol: true,
          items: true,
        },
      });

      await prisma.protocol.update({
        where: {
          id: proposal.protocolId,
        },
        data: {
          status: "PROPOSTA_ENVIADA",
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "MARK_PROPOSAL_AS_SENT",
          entity: "Proposal",
          entityId: String(proposal.id),
          description: `Proposta ${proposal.proposalNumber} marcada como enviada.`,
          ipAddress: req.ip,
        },
      });

      return res.json({
        ...updated,
        publicUrl: `${process.env.FRONTEND_URL || ""}/proposta/${updated.publicToken}`,
      });
    } catch (error) {
      console.error("Erro ao marcar proposta como enviada:", error);

      return res.status(500).json({
        message: "Erro ao marcar proposta como enviada.",
      });
    }
  }
);

// ------------------------------------------------------
// PROPOSTA PÚBLICA / ACEITE DO CLIENTE
// ------------------------------------------------------

app.get("/public/proposals/:token", async (req, res) => {
  try {
    const token = req.params.token;

    const proposal = await prisma.proposal.findUnique({
      where: {
        publicToken: token,
      },
      include: {
        client: true,
        protocol: {
          include: {
            serviceType: true,
          },
        },
        items: {
          orderBy: {
            sortOrder: "asc",
          },
        },
      },
    });

    if (!proposal) {
      return res.status(404).json({
        message: "Proposta não encontrada.",
      });
    }

    return res.json(proposal);
  } catch (error) {
    console.error("Erro ao carregar proposta pública:", error);

    return res.status(500).json({
      message: "Erro ao carregar proposta.",
    });
  }
});

app.post("/public/proposals/:token/accept", async (req, res) => {
  try {
    const token = req.params.token;

    const proposal = await prisma.proposal.findUnique({
      where: {
        publicToken: token,
      },
      include: {
        client: true,
        protocol: true,
      },
    });

    if (!proposal) {
      return res.status(404).json({
        message: "Proposta não encontrada.",
      });
    }

    if (proposal.status !== "ENVIADA") {
      return res.status(400).json({
        message: "Esta proposta não está disponível para aceite.",
      });
    }

    const acceptedTotalAmountCents = requireCanonicalCents(
      proposal.totalAmountCents,
      "Valor total da proposta aceita"
    );

    const updated = await prisma.proposal.update({
      where: {
        id: proposal.id,
      },
      data: {
        status: "ACEITA",
        acceptedAt: new Date(),
      },
      include: {
        client: true,
        protocol: true,
        items: true,
      },
    });

    await createProposalHistory({
      protocolId: proposal.protocolId,
      proposalId: proposal.id,
      eventType: "PROPOSTA_ACEITA",
      title: `Cliente aceitou a proposta ${proposal.proposalNumber}`,
      description:
        proposal.clientMessage ||
        "O cliente aceitou a proposta comercial apresentada.",
      recipient: proposal.client?.email || null,
      senderName: proposal.client?.name || "Cliente",
      senderEmail: proposal.client?.email || null,
      metadata: {
        proposalNumber: proposal.proposalNumber,
        totalAmount: proposal.totalAmount,
        totalAmountCents: acceptedTotalAmountCents,
        entryAmount: proposal.entryAmount,
        entryAmountCents: proposal.entryAmountCents,
        paymentMode: proposal.paymentMode,
        clientMessage: proposal.clientMessage || null,
        acceptedAt: new Date().toISOString(),
      },
    });

    await prisma.protocol.update({
      where: {
        id: proposal.protocolId,
      },
      data: {
        status: "ACORDO_FECHADO",
        ...proposalToProtocolMoney(acceptedTotalAmountCents),
      },
    });

    await prisma.auditLog.create({
      data: {
        action: "CLIENT_ACCEPT_PROPOSAL",
        entity: "Proposal",
        entityId: String(proposal.id),
        description: `Cliente aceitou a proposta ${proposal.proposalNumber}.`,
        metadata: JSON.stringify({
          token,
          proposalNumber: proposal.proposalNumber,
          acceptedAt: new Date().toISOString(),
        }),
      },
    });

    return res.json(updated);
  } catch (error) {
    console.error("Erro ao aceitar proposta:", error);

    if (error instanceof AmbiguousMoneyError) {
      return res.status(409).json({ code: error.code, message: error.message });
    }

    return res.status(500).json({
      message: "Erro ao aceitar proposta.",
    });
  }
});

app.post("/public/proposals/:token/request-adjustment", async (req, res) => {
  try {
    const token = req.params.token;
    const message = String(req.body?.message || "").trim();

    const proposal = await prisma.proposal.findUnique({
      where: {
        publicToken: token,
      },
      include: {
        client: true,
        protocol: true,
      },
    });

    if (!proposal) {
      return res.status(404).json({
        message: "Proposta não encontrada.",
      });
    }

    if (proposal.status !== "ENVIADA") {
      return res.status(400).json({
        message: "Esta proposta não está disponível para solicitação de ajuste.",
      });
    }

    const updated = await prisma.proposal.update({
      where: {
        id: proposal.id,
      },
      data: {
        status: "AJUSTE_SOLICITADO",
        adjustmentRequestedAt: new Date(),
        clientMessage: message || proposal.clientMessage,
      },
      include: {
        client: true,
        protocol: true,
        items: true,
      },
    });

    await createProposalHistory({
      protocolId: proposal.protocolId,
      proposalId: proposal.id,
      eventType: "AJUSTE_SOLICITADO",
      title: `Cliente solicitou ajuste na proposta ${proposal.proposalNumber}`,
      description:
        message || "O cliente solicitou ajuste na proposta comercial.",
      recipient: proposal.client?.email || null,
      senderName: proposal.client?.name || "Cliente",
      senderEmail: proposal.client?.email || null,
      metadata: {
        proposalNumber: proposal.proposalNumber,
        clientMessage: message || null,
        requestedAt: new Date().toISOString(),
      },
    });

    await prisma.auditLog.create({
      data: {
        action: "CLIENT_REQUEST_PROPOSAL_ADJUSTMENT",
        entity: "Proposal",
        entityId: String(proposal.id),
        description: `Cliente solicitou ajuste na proposta ${proposal.proposalNumber}.`,
        metadata: JSON.stringify({
          token,
          message,
        }),
      },
    });

    return res.json(updated);
  } catch (error) {
    console.error("Erro ao solicitar ajuste da proposta:", error);

    return res.status(500).json({
      message: "Erro ao solicitar ajuste da proposta.",
    });
  }
});



app.post("/public/proposals/:token/refuse", async (req, res) => {
  try {
    const token = req.params.token;
    const message = String(req.body?.message || "").trim();

    const proposal = await prisma.proposal.findUnique({
      where: {
        publicToken: token,
      },
      include: {
        client: true,
        protocol: true,
      },
    });

    if (!proposal) {
      return res.status(404).json({
        message: "Proposta não encontrada.",
      });
    }

    if (proposal.status !== "ENVIADA") {
      return res.status(400).json({
        message: "Esta proposta não está disponível para recusa.",
      });
    }

    const updated = await prisma.proposal.update({
      where: {
        id: proposal.id,
      },
      data: {
        status: "RECUSADA",
        refusedAt: new Date(),
        clientMessage: message || proposal.clientMessage,
      },
      include: {
        client: true,
        protocol: true,
        items: true,
      },
    });

    await createProposalHistory({
      protocolId: proposal.protocolId,
      proposalId: proposal.id,
      eventType: "PROPOSTA_RECUSADA",
      title: `Cliente recusou a proposta ${proposal.proposalNumber}`,
      description:
        message || "O cliente recusou a proposta comercial apresentada.",
      recipient: proposal.client?.email || null,
      senderName: proposal.client?.name || "Cliente",
      senderEmail: proposal.client?.email || null,
      metadata: {
        proposalNumber: proposal.proposalNumber,
        clientMessage: message || null,
        refusedAt: new Date().toISOString(),
      },
    });

    await prisma.auditLog.create({
      data: {
        action: "CLIENT_REFUSE_PROPOSAL",
        entity: "Proposal",
        entityId: String(proposal.id),
        description: `Cliente recusou a proposta ${proposal.proposalNumber}.`,
        metadata: JSON.stringify({
          token,
          message,
        }),
      },
    });

    return res.json(updated);
  } catch (error) {
    console.error("Erro ao recusar proposta:", error);

    return res.status(500).json({
      message: "Erro ao recusar proposta.",
    });
  }
});

// ------------------------------------------------------
// COBRANÇAS / BOLETO PIX / DOCUMENTOS FISCAIS
// ------------------------------------------------------

/*
 * Conferência pública de recibo (QR Code do PDF).
 * Mostra só o necessário para provar a autenticidade;
 * o documento do pagador aparece mascarado.
 */
app.get("/public/receipts/:hash", async (req, res) => {
  try {
    const hash = String(req.params.hash || "").trim().toLowerCase();

    if (!/^[a-f0-9]{64}$/.test(hash)) {
      return res.status(400).json({ message: "Código de verificação inválido." });
    }

    const charge = await prisma.billingCharge.findFirst({
      where: { verificationHash: hash },
      include: {
        client: { select: { name: true, cpfCnpj: true } },
        financialTransaction: {
          select: { id: true, description: true, status: true, amountCents: true, paidAt: true },
        },
      },
    });

    if (!charge || !charge.financialTransaction) {
      return res.status(404).json({ message: "Recibo não encontrado." });
    }

    const company = await getCompanySettings();
    const paid = charge.status === "PAGA" && charge.financialTransaction.status === "PAGO";

    return res.json({
      valid: paid,
      status: paid ? "PAGO" : charge.status,
      receiptNumber: `REC-FIN-${String(charge.financialTransaction.id).padStart(6, "0")}`,
      verificationCode: shortVerificationCode(hash),
      description: charge.financialTransaction.description || charge.description,
      payerName: charge.client?.name || null,
      payerDocument: maskCpfCnpj(charge.client?.cpfCnpj),
      amountCents: charge.paidAmountCents ?? charge.financialTransaction.amountCents ?? charge.amountCents,
      paidAt: charge.paidAt || charge.financialTransaction.paidAt,
      txid: charge.txid,
      endToEndId: bbEndToEndIdFromRaw(charge.rawResponse),
      issuerName: company.companyLegalName || company.companyName,
      issuerCnpj: formatCpfCnpj(company.companyCnpj),
    });
  } catch (error) {
    console.error("Erro na conferência pública do recibo:", error);
    return res.status(500).json({ message: "Erro ao conferir o recibo." });
  }
});

/*
 * Situação "ao vivo" da cobrança para a página pública.
 * Só aceita o token público (nunca o id numérico). Com a página
 * aberta, consulta o BB no máximo a cada 15 s por cobrança e dá a
 * baixa automática assim que o Pix for pago.
 */
const publicChargeLastBbCheck = new Map<number, number>();

app.get("/public/billing-charges/:token/status", async (req, res) => {
  try {
    const token = await expandShortChargeToken(String(req.params.token || "").trim());

    if (!token || /^\d+$/.test(token)) {
      return res.status(400).json({ message: "Identificador inválido." });
    }

    let charge = await prisma.billingCharge.findFirst({
      where: { publicToken: token },
      select: {
        id: true,
        status: true,
        provider: true,
        txid: true,
        financialTransactionId: true,
        paidAt: true,
        paidAmountCents: true,
      },
    });

    if (!charge) {
      return res.status(404).json({ message: "Cobrança não encontrada." });
    }

    const open = ["EMITIDA", "ENVIADA", "VENCIDA"].includes(charge.status);
    const last = publicChargeLastBbCheck.get(charge.id) || 0;

    if (
      open &&
      charge.provider === "BANCO_DO_BRASIL" &&
      charge.txid &&
      charge.financialTransactionId &&
      Date.now() - last > 15000
    ) {
      publicChargeLastBbCheck.set(charge.id, Date.now());

      const fake: any = {
        statusCode: 200,
        body: null,
        status(code: number) { this.statusCode = code; return this; },
        json(payload: any) { this.body = payload; return this; },
      };

      await reconcileBbBillingChargeHandler(
        {
          params: { id: String(charge.id) },
          user: { id: null, name: "PAGINA_PUBLICA", email: null, role: "SYSTEM" },
          ip: req.ip,
        } as any,
        fake
      );

      if (fake.body?.reconciled) {
        charge = await prisma.billingCharge.findUnique({
          where: { id: charge.id },
          select: {
            id: true,
            status: true,
            provider: true,
            txid: true,
            financialTransactionId: true,
            paidAt: true,
            paidAmountCents: true,
          },
        });
      }
    }

    return res.json({
      status: charge?.status,
      paidAt: charge?.paidAt || null,
      paidAmountCents: charge?.paidAmountCents ?? null,
    });
  } catch (error) {
    console.error("Erro ao consultar situação pública da cobrança:", error);
    return res.status(500).json({ message: "Erro ao consultar a cobrança." });
  }
});

app.get("/public/billing-charges/:identifier", async (req, res) => {
  try {
    const identifier = await expandShortChargeToken(String(req.params.identifier || "").trim());

    if (!identifier) {
      return res.status(400).json({
        message: "Identificador da cobrança inválido.",
      });
    }

    const numericId =
      /^\d+$/.test(identifier)
        ? Number(identifier)
        : null;

    const charge = await prisma.billingCharge.findFirst({
      where: {
        OR: [
          {
            publicToken: identifier,
          },
          ...(numericId
            ? [
                {
                  id: numericId,
                },
              ]
            : []),
        ],
      },
      include: {
        client: {
          select: {
            id: true,
            name: true,
            email: true,
            cpfCnpj: true,
          },
        },
        protocol: {
          include: {
            serviceType: true,
          },
        },
        contract: {
          select: {
            id: true,
            contractNumber: true,
            status: true,
            signedAt: true,
          },
        },
        fiscalDocuments: {
          where: {
            status: "ANEXADO",
          },
          orderBy: {
            createdAt: "desc",
          },
        },
      },
    });

    if (!charge) {
      return res.status(404).json({
        message: "Cobrança não encontrada.",
      });
    }

    if (
      charge.status === "RASCUNHO" ||
      charge.status === "AGUARDANDO_DOCUMENTO_FISCAL" ||
      charge.status === "PRONTA_PARA_EMISSAO" ||
      charge.status === "CANCELADA" ||
      charge.status === "ERRO"
    ) {
      return res.status(400).json({
        message: "Esta cobrança ainda não está disponível para o cliente.",
      });
    }

    return res.json(charge);
  } catch (error) {
    console.error("Erro ao carregar cobrança pública:", error);

    return res.status(500).json({
      message: "Erro ao carregar cobrança.",
    });
  }
});

app.get(
  "/billing-charges",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const protocolId = req.query.protocolId
        ? Number(req.query.protocolId)
        : null;

      const charges = await prisma.billingCharge.findMany({
        where: protocolId ? { protocolId } : undefined,
        orderBy: {
          createdAt: "desc",
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: {
            include: {
              proposal: true,
            },
          },
          fiscalDocuments: {
            orderBy: {
              createdAt: "desc",
            },
          },
          createdBy: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      });

      return res.json(charges);
    } catch (error) {
      console.error("Erro ao listar cobranças:", error);

      return res.status(500).json({
        message: "Erro ao listar cobranças.",
      });
    }
  }
);

app.get(
  "/billing-charges/:id",
  authMiddleware,
  requireRoles(["ATENDENTE", "GERENTE", "PROGRAMADOR"]),
  async (req, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID da cobrança inválido.",
        });
      }

      const charge = await prisma.billingCharge.findUnique({
        where: { id },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: {
            include: {
              proposal: true,
            },
          },
          fiscalDocuments: {
            orderBy: {
              createdAt: "desc",
            },
          },
          createdBy: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      });

      if (!charge) {
        return res.status(404).json({
          message: "Cobrança não encontrada.",
        });
      }

      return res.json(charge);
    } catch (error) {
      console.error("Erro ao buscar cobrança:", error);

      return res.status(500).json({
        message: "Erro ao buscar cobrança.",
      });
    }
  }
);

app.post(
  "/contracts/:id/payment-schedule/:scheduleId/extend-due-date",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const contractId =
        Number(req.params.id);

      const scheduleId =
        Number(req.params.scheduleId);

      if (!contractId) {
        return res.status(400).json({
          message:
            "ID do contrato inválido.",
        });
      }

      if (!scheduleId) {
        return res.status(400).json({
          message:
            "ID da etapa financeira inválido.",
        });
      }

      const justification =
        String(
          req.body?.justification ||
          ""
        ).trim();

      if (
        justification.length < 10
      ) {
        return res.status(400).json({
          message:
            "Informe uma justificativa para a prorrogação com pelo menos 10 caracteres.",
        });
      }

      const rawNewDueDate =
        String(
          req.body?.newDueDate ||
          ""
        ).slice(0, 10);

      if (!rawNewDueDate) {
        return res.status(400).json({
          message:
            "Informe o novo vencimento.",
        });
      }

      /*
       * Meio-dia UTC evita deslocamento acidental
       * da data contratual entre fusos.
       */
      const newDueDate =
        new Date(
          `${rawNewDueDate}T12:00:00.000Z`
        );

      if (
        Number.isNaN(
          newDueDate.getTime()
        )
      ) {
        return res.status(400).json({
          message:
            "Novo vencimento inválido.",
        });
      }

      const contract =
        await prisma.contract.findUnique({
          where: {
            id: contractId,
          },
          include: {
            client: true,

            protocol: {
              include: {
                serviceType: true,
              },
            },

            proposal: true,

            paymentSchedule: {
              where: {
                id: scheduleId,
              },
              include: {
                dueDateExtensions: {
                  where: {
                    status: "ATIVA",
                  },
                  orderBy: {
                    createdAt:
                      "desc",
                  },
                },
              },
            },

            billingCharges: true,
          },
        });

      if (!contract) {
        return res.status(404).json({
          message:
            "Contrato não encontrado.",
        });
      }

      if (
        contract.status !==
        "ASSINADO"
      ) {
        return res.status(400).json({
          message:
            "Somente contratos assinados podem ter vencimentos prorrogados.",
        });
      }

      const schedule =
        contract.paymentSchedule[0];

      if (!schedule) {
        return res.status(404).json({
          message:
            "A etapa financeira informada não pertence a este contrato.",
        });
      }

      /*
       * Localiza exatamente a BillingCharge correspondente,
       * caso ela já tenha sido preparada.
       */
      const matchingCharge =
        contract.billingCharges.find(
          (charge) => {
            if (
              schedule.type ===
              "ENTRADA"
            ) {
              return (
                charge.chargeType ===
                  "ENTRADA" &&
                charge.status !==
                  "CANCELADA" &&
                charge.status !==
                  "ERRO"
              );
            }

            return (
              charge.chargeType ===
                "PARCELA" &&
              Number(
                charge.installmentNumber
              ) ===
                Number(
                  schedule.installmentNumber
                ) &&
              charge.status !==
                "CANCELADA" &&
              charge.status !==
                "ERRO"
            );
          }
        ) || null;

      /*
       * Pagamento liquidado nunca pode ser prorrogado.
       */
      if (
        matchingCharge?.status ===
        "PAGA"
      ) {
        return res.status(409).json({
          message:
            "Esta etapa já está paga e não pode ter o vencimento prorrogado.",
          code:
            "PAYMENT_ALREADY_PAID",
          billingChargeId:
            matchingCharge.id,
        });
      }

      /*
       * Cobrança já emitida:
       *
       * Para cobrança Pix com vencimento do Banco do Brasil,
       * NÃO geramos novo TXID.
       *
       * O mesmo /cobv/{txid} será alterado através de PATCH,
       * preservando:
       *
       * - TXID;
       * - valor;
       * - pagador;
       * - vínculo contratual;
       * - histórico da cobrança.
       */
      const hasBankEmission =
        Boolean(
          matchingCharge &&
          (
            matchingCharge.status === "EMITIDA" ||
            matchingCharge.status === "ENVIADA" ||
            matchingCharge.status === "VENCIDA" ||
            matchingCharge.txid ||
            matchingCharge.externalId
          )
        );

      if (
        hasBankEmission &&
        matchingCharge?.provider !== "BANCO_DO_BRASIL"
      ) {
        return res.status(409).json({
          message:
            "Esta cobrança já foi emitida, mas não pertence ao provedor Banco do Brasil. O vencimento não pode ser alterado automaticamente.",
          code:
            "BILLING_PROVIDER_UNSUPPORTED_FOR_EXTENSION",
          billingChargeId:
            matchingCharge?.id || null,
          provider:
            matchingCharge?.provider || null,
        });
      }

      if (
        hasBankEmission &&
        !matchingCharge?.txid
      ) {
        return res.status(409).json({
          message:
            "A cobrança já possui emissão bancária, mas não possui TXID registrado. A prorrogação automática foi bloqueada para evitar divergência com o Banco do Brasil.",
          code:
            "BILLING_TXID_REQUIRED_FOR_EXTENSION",
          billingChargeId:
            matchingCharge?.id || null,
        });
      }

      const currentExtension =
        schedule
          .dueDateExtensions[0] ||
        null;

      const effectiveDueDate =
        currentExtension?.newDueDate ||
        schedule.dueDate;

      if (
        newDueDate.getTime() <=
        new Date(
          effectiveDueDate
        ).getTime()
      ) {
        return res.status(400).json({
          message:
            "O novo vencimento deve ser posterior ao vencimento atualmente vigente.",
        });
      }

      /*
       * =====================================================
       * SINCRONIZAÇÃO COM BANCO DO BRASIL
       * =====================================================
       *
       * Regra:
       *
       * 1. Se ainda não houve emissão bancária:
       *    altera somente o estado local.
       *
       * 2. Se já existe /cobv emitida:
       *    altera PRIMEIRO o vencimento no BB.
       *
       * 3. Confirma a cobrança no BB pelo mesmo TXID.
       *
       * 4. Somente depois grava a prorrogação local.
       *
       * Não geramos novo TXID.
       */
      let bbDueDateUpdateResult: any =
        null;

      let bbDueDateConfirmation: any =
        null;

      if (
        hasBankEmission &&
        matchingCharge?.txid
      ) {
        try {
          bbDueDateUpdateResult =
            await updateBbPixDueChargeDueDate({
              txid:
                matchingCharge.txid,

              dueDate:
                newDueDate,
            });

          /*
           * Read-after-write.
           *
           * Não confiamos apenas no retorno do PATCH.
           * Consultamos a mesma cobv pelo TXID.
           */
          bbDueDateConfirmation =
            await getBbPixDueCharge(
              matchingCharge.txid
            );

          const confirmedDueDate =
            String(
              bbDueDateConfirmation
                ?.calendario
                ?.dataDeVencimento ||
              ""
            ).slice(0, 10);

          const expectedDueDate =
            newDueDate
              .toISOString()
              .slice(0, 10);

          if (
            confirmedDueDate !==
            expectedDueDate
          ) {
            throw new Error(
              `O Banco do Brasil não confirmou o novo vencimento. Esperado: ${expectedDueDate}; retornado: ${confirmedDueDate || "não informado"}.`
            );
          }
        } catch (bbError: any) {
          console.error(
            "Erro ao prorrogar cobrança /cobv no Banco do Brasil:",
            {
              billingChargeId:
                matchingCharge.id,

              txid:
                matchingCharge.txid,

              previousDueDate:
                effectiveDueDate,

              newDueDate,

              message:
                bbError?.message,

              status:
                bbError?.response?.status,

              data:
                bbError?.response?.data,
            }
          );

          return res.status(502).json({
            message:
              "O Banco do Brasil não confirmou a alteração do vencimento. Nenhuma alteração local foi realizada.",

            code:
              "BB_DUE_DATE_EXTENSION_FAILED",

            billingChargeId:
              matchingCharge.id,

            txid:
              matchingCharge.txid,

            bbStatus:
              bbError?.response?.status ||
              null,

            bbData:
              bbError?.response?.data ||
              null,
          });
        }
      }

      /*
       * =====================================================
       * TRANSAÇÃO LOCAL
       * =====================================================
       *
       * - preserva cronograma original;
       * - substitui eventual prorrogação ativa;
       * - cria nova prorrogação;
       * - sincroniza BillingCharge;
       * - sincroniza lançamento financeiro pendente.
       *
       * Caso a transação local falhe depois de o BB já ter
       * sido alterado, fazemos uma tentativa compensatória
       * de restaurar o vencimento anterior no BB.
       */
      let extension;

      try {
        extension =
          await prisma.$transaction(
            async (tx) => {
            if (currentExtension) {
              await tx.paymentDueDateExtension.update({
                where: {
                  id:
                    currentExtension.id,
                },
                data: {
                  status:
                    "SUBSTITUIDA",
                },
              });
            }

            const created =
              await tx.paymentDueDateExtension.create({
                data: {
                  contractId:
                    contract.id,

                  contractPaymentScheduleId:
                    schedule.id,

                  billingChargeId:
                    matchingCharge?.id ||
                    null,

                  previousDueDate:
                    effectiveDueDate,

                  newDueDate,

                  justification,

                  status:
                    "ATIVA",

                  createdById:
                    req.user?.id ||
                    null,
                },
              });

            if (matchingCharge) {
              await tx.billingCharge.update({
                where: {
                  id:
                    matchingCharge.id,
                },
                data: {
                  dueDate:
                    newDueDate,

                  /*
                   * Uma cobrança vencida que recebeu novo
                   * vencimento futuro deixa de estar vencida.
                   *
                   * Se ela já havia sido enviada ao cliente,
                   * volta para ENVIADA. Caso contrário,
                   * volta para EMITIDA.
                   */
                  ...(matchingCharge.status ===
                  "VENCIDA"
                    ? {
                        status:
                          matchingCharge.sentToClientAt
                            ? "ENVIADA"
                            : "EMITIDA",
                      }
                    : {}),
                },
              });

              if (
                matchingCharge
                  .financialTransactionId
              ) {
                const financialTransaction =
                  await tx.financialTransaction.findUnique({
                    where: {
                      id:
                        matchingCharge
                          .financialTransactionId,
                    },
                  });

                if (
                  financialTransaction &&
                  financialTransaction.status ===
                    "PENDENTE"
                ) {
                  await tx.financialTransaction.update({
                    where: {
                      id:
                        financialTransaction.id,
                    },
                    data: {
                      dueDate:
                        newDueDate,

                      competenceMonth:
                        getCompetenceMonthFromDate(
                          newDueDate
                        ),
                    },
                  });
                }
              }
            }

              return created;
            }
          );
      } catch (localError) {
        /*
         * COMPENSAÇÃO:
         *
         * Banco alterado + banco local falhou.
         * Tentamos devolver a /cobv ao vencimento que
         * estava vigente antes desta operação.
         */
        if (
          hasBankEmission &&
          matchingCharge?.txid
        ) {
          try {
            await updateBbPixDueChargeDueDate({
              txid:
                matchingCharge.txid,

              dueDate:
                effectiveDueDate,
            });

            console.warn(
              "Prorrogação local falhou; vencimento da cobrança foi restaurado no Banco do Brasil.",
              {
                billingChargeId:
                  matchingCharge.id,

                txid:
                  matchingCharge.txid,

                restoredDueDate:
                  effectiveDueDate,
              }
            );
          } catch (rollbackError: any) {
            console.error(
              "ERRO CRÍTICO: falha local e também falha ao restaurar vencimento no Banco do Brasil.",
              {
                billingChargeId:
                  matchingCharge.id,

                txid:
                  matchingCharge.txid,

                intendedRollbackDueDate:
                  effectiveDueDate,

                rollbackMessage:
                  rollbackError?.message,

                rollbackStatus:
                  rollbackError
                    ?.response
                    ?.status,

                rollbackData:
                  rollbackError
                    ?.response
                    ?.data,
              }
            );
          }
        }

        throw localError;
      }

      const stageLabel =
        schedule.type ===
        "ENTRADA"
          ? "entrada"
          : `parcela ${schedule.installmentNumber}/${
              schedule.totalInstallments ||
              "-"
            }`;

      await createProposalHistory({
        protocolId:
          contract.protocolId,

        proposalId:
          contract.proposalId ||
          null,

        eventType:
          "VENCIMENTO_PRORROGADO",

        title:
          `Vencimento da ${stageLabel} prorrogado`,

        description:
          `O vencimento da ${stageLabel} do contrato ${contract.contractNumber} foi prorrogado mediante justificativa registrada no sistema.`,

        senderName:
          req.user?.name ||
          null,

        senderEmail:
          req.user?.email ||
          null,

        createdById:
          req.user?.id ||
          null,

        metadata: {
          extensionId:
            extension.id,

          contractId:
            contract.id,

          contractNumber:
            contract.contractNumber,

          contractPaymentScheduleId:
            schedule.id,

          billingChargeId:
            matchingCharge?.id ||
            null,

          type:
            schedule.type,

          installmentNumber:
            schedule.installmentNumber,

          originalDueDate:
            schedule.dueDate,

          previousDueDate:
            effectiveDueDate,

          newDueDate,

          justification,

          bankDueDateUpdated:
            Boolean(
              hasBankEmission &&
              matchingCharge?.txid
            ),

          bankTxid:
            matchingCharge?.txid ||
            null,

          bbDueDateUpdateResult:
            bbDueDateUpdateResult ||
            null,

          bbDueDateConfirmation:
            bbDueDateConfirmation ||
            null,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId:
            req.user?.id ||
            null,

          userName:
            req.user?.name ||
            null,

          userEmail:
            req.user?.email ||
            null,

          userRole:
            req.user?.role ||
            null,

          action:
            "EXTEND_CONTRACT_PAYMENT_DUE_DATE",

          entity:
            "PaymentDueDateExtension",

          entityId:
            String(
              extension.id
            ),

          description:
            `Vencimento da ${stageLabel} do contrato ${contract.contractNumber} prorrogado.`,

          ipAddress:
            req.ip,

          metadata:
            safeJson({
              contractId:
                contract.id,

              contractNumber:
                contract.contractNumber,

              contractPaymentScheduleId:
                schedule.id,

              billingChargeId:
                matchingCharge?.id ||
                null,

              originalDueDate:
                schedule.dueDate,

              previousDueDate:
                effectiveDueDate,

              newDueDate,

              justification,

              bankDueDateUpdated:
                Boolean(
                  hasBankEmission &&
                  matchingCharge?.txid
                ),

              bankTxid:
                matchingCharge?.txid ||
                null,

              bbDueDateUpdateResult:
                bbDueDateUpdateResult ||
                null,

              bbDueDateConfirmation:
                bbDueDateConfirmation ||
                null,
            }),
        },
      });


      /*
       * =====================================================
       * NOTIFICAÇÃO AO CLIENTE
       * =====================================================
       *
       * Esta etapa é deliberadamente NÃO TRANSACIONAL.
       *
       * Neste ponto:
       * - o Banco do Brasil já confirmou a alteração,
       *   quando aplicável;
       * - a transação local já foi concluída;
       * - o histórico administrativo já foi gravado.
       *
       * Portanto uma eventual falha de SMTP NÃO desfaz
       * a prorrogação financeira.
       */
      let extensionEmailResult: {
        sent: boolean;
        messageId?: string | null;
        error?: string | null;
      } = {
        sent: false,
      };

      if (contract.client.email) {
        try {
          const settings =
            await getSmtpSettings();

          const company =
            await getCompanySettings();

          const transporter =
            await createTransporterFromSettings();

          if (!transporter) {
            throw new Error(
              "SMTP não configurado para envio da notificação de prorrogação."
            );
          }

          const stageEmailLabel =
            schedule.type === "ENTRADA"
              ? "Entrada"
              : `Parcela ${schedule.installmentNumber}${
                  schedule.totalInstallments
                    ? ` de ${schedule.totalInstallments}`
                    : ""
                }`;

          const previousDueDateFormatted =
            formatDateBR(
              effectiveDueDate
            );

          const newDueDateFormatted =
            formatDateBR(
              newDueDate
            );

          const amountFormatted =
            formatCurrencyBRFromCents(
              schedule.amountCents
            );

          /*
           * Só mostramos acesso direto à cobrança quando ela
           * realmente está disponível para o cliente.
           *
           * Cobrança apenas preparada não recebe botão.
           */
          const clientChargeAvailable =
            Boolean(
              matchingCharge &&
              (
                matchingCharge.status ===
                  "EMITIDA" ||
                matchingCharge.status ===
                  "ENVIADA" ||
                matchingCharge.status ===
                  "VENCIDA"
              ) &&
              matchingCharge.txid
            );

          const chargeUrl =
            clientChargeAvailable &&
            matchingCharge
              ? getChargePublicUrl(
                  matchingCharge
                )
              : null;

          const chargeAccessHtml =
            chargeUrl
              ? `
                <div
                  style="
                    margin:26px 0;
                    text-align:center;
                  "
                >
                  <a
                    href="${escapeHtml(chargeUrl)}"
                    target="_blank"
                    style="
                      display:inline-block;
                      background:#123c32;
                      color:#ffffff;
                      text-decoration:none;
                      padding:14px 26px;
                      border-radius:999px;
                      font-weight:bold;
                    "
                  >
                    Acessar cobrança
                  </a>
                </div>

                <p
                  style="
                    font-size:13px;
                    color:#64748b;
                    line-height:1.5;
                  "
                >
                  Caso o botão não funcione, copie e cole
                  este endereço no navegador:<br>
                  ${escapeHtml(chargeUrl)}
                </p>
              `
              : `
                <div
                  style="
                    background:#f8fafc;
                    border:1px solid #e2e8f0;
                    border-radius:14px;
                    padding:16px 18px;
                    margin:20px 0;
                    color:#475569;
                    line-height:1.6;
                  "
                >
                  A cobrança desta etapa ainda não está
                  disponível para pagamento. Ela será
                  disponibilizada conforme o fluxo financeiro
                  previsto no contrato.
                </div>
              `;

          const html = `
            <div
              style="
                font-family:Arial,sans-serif;
                background:#f4f7f5;
                padding:24px;
              "
            >
              <div
                style="
                  max-width:760px;
                  margin:0 auto;
                  background:#ffffff;
                  border-radius:20px;
                  overflow:hidden;
                  border:1px solid #dbe7df;
                "
              >
                <div
                  style="
                    background:#123c32;
                    color:#ffffff;
                    padding:26px;
                  "
                >
                  <div
                    style="
                      font-size:12px;
                      text-transform:uppercase;
                      letter-spacing:.08em;
                      color:#d8f3e5;
                      margin-bottom:8px;
                    "
                  >
                    Atualização financeira contratual
                  </div>

                  <h1
                    style="
                      margin:0;
                      font-size:24px;
                    "
                  >
                    Novo vencimento autorizado
                  </h1>

                  <p
                    style="
                      margin:8px 0 0;
                      color:#d8f3e5;
                    "
                  >
                    ${escapeHtml(
                      company.companyName ||
                      "AMAZONIKA Engenharia & Meio Ambiente"
                    )}
                  </p>
                </div>

                <div
                  style="
                    padding:28px;
                    color:#1f2937;
                  "
                >
                  <p>
                    Prezado(a)
                    <strong>${escapeHtml(
                      contract.client.name
                    )}</strong>,
                  </p>

                  <p
                    style="
                      line-height:1.65;
                    "
                  >
                    Informamos que foi autorizada uma
                    prorrogação de vencimento referente ao
                    contrato
                    <strong>${escapeHtml(
                      contract.contractNumber
                    )}</strong>.
                  </p>

                  <div
                    style="
                      background:#f8fbf9;
                      border:1px solid #dfe7e2;
                      border-radius:16px;
                      padding:18px;
                      margin:20px 0;
                    "
                  >
                    <p>
                      <strong>Contrato:</strong>
                      ${escapeHtml(
                        contract.contractNumber
                      )}
                    </p>

                    <p>
                      <strong>Protocolo:</strong>
                      ${escapeHtml(
                        contract.protocol
                          .protocolNumber
                      )}
                    </p>

                    <p>
                      <strong>Serviço:</strong>
                      ${escapeHtml(
                        contract.protocol
                          .serviceType
                          .name
                      )}
                    </p>

                    <p>
                      <strong>Etapa:</strong>
                      ${escapeHtml(
                        stageEmailLabel
                      )}
                    </p>

                    <p>
                      <strong>Valor:</strong>
                      ${escapeHtml(
                        amountFormatted
                      )}
                    </p>
                  </div>

                  <div
                    style="
                      background:#effaf5;
                      border:1px solid #b9e5cf;
                      border-radius:16px;
                      padding:18px;
                      margin:20px 0;
                    "
                  >
                    <p
                      style="
                        margin:0 0 12px;
                        font-weight:bold;
                        color:#123c32;
                      "
                    >
                      Alteração do vencimento
                    </p>

                    <p>
                      <strong>Vencimento anterior:</strong>
                      ${escapeHtml(
                        previousDueDateFormatted
                      )}
                    </p>

                    <p>
                      <strong>Novo vencimento vigente:</strong>
                      <span
                        style="
                          color:#0f766e;
                          font-weight:bold;
                        "
                      >
                        ${escapeHtml(
                          newDueDateFormatted
                        )}
                      </span>
                    </p>
                  </div>

                  <p
                    style="
                      line-height:1.65;
                    "
                  >
                    O valor contratado
                    <strong>não foi alterado</strong>.
                    A modificação refere-se exclusivamente
                    ao vencimento desta etapa financeira.
                  </p>

                  ${chargeAccessHtml}

                  <div
                    style="
                      margin-top:28px;
                      padding-top:18px;
                      border-top:1px solid #e5e7eb;
                      color:#64748b;
                      font-size:13px;
                      line-height:1.6;
                    "
                  >
                    Esta é uma comunicação automática
                    vinculada ao histórico financeiro do
                    contrato ${escapeHtml(
                      contract.contractNumber
                    )}.
                  </div>
                </div>
              </div>
            </div>
          `;

          const info =
            await transporter.sendMail({
              from:
                settings.smtpFrom,

              to:
                contract.client.email,

              subject:
                `Novo vencimento autorizado — ${contract.contractNumber}`,

              html,

              attachments:
                getEmailImageAttachments(),
            });

          extensionEmailResult = {
            sent: true,
            messageId:
              info.messageId ||
              null,
          };

          /*
           * Histórico independente da própria prorrogação.
           */
          try {
            await createProposalHistory({
              protocolId:
                contract.protocolId,

              proposalId:
                contract.proposalId ||
                null,

              eventType:
                "NOTIFICACAO_PRORROGACAO_ENVIADA",

              title:
                `Notificação de prorrogação enviada ao cliente`,

              description:
                `O novo vencimento da ${stageEmailLabel.toLowerCase()} do contrato ${contract.contractNumber} foi comunicado por e-mail ao cliente.`,

              recipient:
                contract.client.email,

              senderName:
                req.user?.name ||
                null,

              senderEmail:
                req.user?.email ||
                null,

              createdById:
                req.user?.id ||
                null,

              metadata: {
                extensionId:
                  extension.id,

                contractId:
                  contract.id,

                contractNumber:
                  contract.contractNumber,

                contractPaymentScheduleId:
                  schedule.id,

                billingChargeId:
                  matchingCharge?.id ||
                  null,

                recipient:
                  contract.client.email,

                previousDueDate:
                  effectiveDueDate,

                newDueDate,

                amountCents:
                  schedule.amountCents,

                messageId:
                  info.messageId ||
                  null,

                accepted:
                  info.accepted,

                rejected:
                  info.rejected,

                chargeUrl:
                  chargeUrl ||
                  null,
              },
            });
          } catch (
            historyError
          ) {
            console.error(
              "Falha ao registrar histórico do envio da notificação de prorrogação:",
              historyError
            );
          }

          /*
           * AuditLog do envio.
           */
          try {
            await prisma.auditLog.create({
              data: {
                userId:
                  req.user?.id ||
                  null,

                userName:
                  req.user?.name ||
                  null,

                userEmail:
                  req.user?.email ||
                  null,

                userRole:
                  req.user?.role ||
                  null,

                action:
                  "SEND_PAYMENT_DUE_DATE_EXTENSION_EMAIL",

                entity:
                  "PaymentDueDateExtension",

                entityId:
                  String(
                    extension.id
                  ),

                description:
                  `Notificação do novo vencimento do contrato ${contract.contractNumber} enviada ao cliente.`,

                ipAddress:
                  req.ip,

                metadata:
                  safeJson({
                    extensionId:
                      extension.id,

                    contractId:
                      contract.id,

                    contractPaymentScheduleId:
                      schedule.id,

                    billingChargeId:
                      matchingCharge?.id ||
                      null,

                    recipient:
                      contract.client.email,

                    previousDueDate:
                      effectiveDueDate,

                    newDueDate,

                    messageId:
                      info.messageId ||
                      null,

                    chargeUrl:
                      chargeUrl ||
                      null,
                  }),
              },
            });
          } catch (
            auditError
          ) {
            console.error(
              "Falha ao registrar AuditLog do e-mail de prorrogação:",
              auditError
            );
          }
        } catch (
          emailError: any
        ) {
          const emailErrorMessage =
            emailError?.message ||
            "Erro desconhecido no envio da notificação.";

          extensionEmailResult = {
            sent: false,
            error:
              emailErrorMessage,
          };

          console.error(
            "Prorrogação concluída, mas a notificação por e-mail falhou:",
            {
              extensionId:
                extension.id,

              contractId:
                contract.id,

              recipient:
                contract.client.email,

              message:
                emailErrorMessage,
            }
          );

          /*
           * A falha do e-mail NÃO altera nem desfaz
           * a prorrogação já realizada.
           */
          try {
            await createProposalHistory({
              protocolId:
                contract.protocolId,

              proposalId:
                contract.proposalId ||
                null,

              eventType:
                "NOTIFICACAO_PRORROGACAO_FALHOU",

              title:
                "Falha no envio da notificação de prorrogação",

              description:
                `O vencimento foi prorrogado com sucesso, porém não foi possível enviar a comunicação automática para ${contract.client.email}.`,

              recipient:
                contract.client.email,

              senderName:
                req.user?.name ||
                null,

              senderEmail:
                req.user?.email ||
                null,

              createdById:
                req.user?.id ||
                null,

              metadata: {
                extensionId:
                  extension.id,

                contractId:
                  contract.id,

                contractNumber:
                  contract.contractNumber,

                contractPaymentScheduleId:
                  schedule.id,

                billingChargeId:
                  matchingCharge?.id ||
                  null,

                recipient:
                  contract.client.email,

                previousDueDate:
                  effectiveDueDate,

                newDueDate,

                error:
                  emailErrorMessage,
              },
            });
          } catch (
            failureHistoryError
          ) {
            console.error(
              "Falha adicional ao registrar histórico da falha de e-mail:",
              failureHistoryError
            );
          }
        }
      } else {
        extensionEmailResult = {
          sent: false,
          error:
            "Cliente sem e-mail cadastrado.",
        };

        /*
         * Ausência de e-mail também não bloqueia
         * a alteração financeira.
         */
        try {
          await createProposalHistory({
            protocolId:
              contract.protocolId,

            proposalId:
              contract.proposalId ||
              null,

            eventType:
              "NOTIFICACAO_PRORROGACAO_FALHOU",

            title:
              "Cliente sem e-mail para notificação da prorrogação",

            description:
              "O vencimento foi prorrogado, mas o cliente não possui e-mail cadastrado para recebimento da comunicação automática.",

            senderName:
              req.user?.name ||
              null,

            senderEmail:
              req.user?.email ||
              null,

            createdById:
              req.user?.id ||
              null,

            metadata: {
              extensionId:
                extension.id,

              contractId:
                contract.id,

              contractNumber:
                contract.contractNumber,

              contractPaymentScheduleId:
                schedule.id,

              billingChargeId:
                matchingCharge?.id ||
                null,

              previousDueDate:
                effectiveDueDate,

              newDueDate,

              reason:
                "CLIENT_EMAIL_NOT_REGISTERED",
            },
          });
        } catch (
          noEmailHistoryError
        ) {
          console.error(
            "Falha ao registrar ausência de e-mail do cliente:",
            noEmailHistoryError
          );
        }
      }

      return res.status(201).json({
        extension,

        payment: {
          scheduleId:
            schedule.id,

          type:
            schedule.type,

          installmentNumber:
            schedule.installmentNumber,

          amountCents:
            schedule.amountCents,

          originalDueDate:
            schedule.dueDate,

          previousDueDate:
            effectiveDueDate,

          effectiveDueDate:
            newDueDate,

          billingChargeId:
            matchingCharge?.id ||
            null,

          bankChargeUpdated:
            Boolean(
              hasBankEmission &&
              matchingCharge?.txid
            ),

          txid:
            matchingCharge?.txid ||
            null,
        },

        notification: {
          email:
            contract.client.email ||
            null,

          sent:
            extensionEmailResult.sent,

          messageId:
            extensionEmailResult.messageId ||
            null,

          error:
            extensionEmailResult.error ||
            null,
        },
      });
    } catch (error) {
      console.error(
        "Erro ao prorrogar vencimento:",
        error
      );

      return res.status(500).json({
        message:
          error instanceof Error
            ? error.message
            : "Erro ao prorrogar vencimento.",
      });
    }
  }
);


app.post(
  "/contracts/:id/generate-entry-charge",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const contractId = Number(req.params.id);

      if (!contractId) {
        return res.status(400).json({
          message: "ID do contrato inválido.",
        });
      }

      const contract = await prisma.contract.findUnique({
        where: {
          id: contractId,
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          proposal: true,
          paymentSchedule: {
            orderBy: [
              { dueDate: "asc" },
              { installmentNumber: "asc" },
            ],
          },
          billingCharges: true,
        },
      });

      if (!contract) {
        return res.status(404).json({
          message: "Contrato não encontrado.",
        });
      }

      if (contract.status !== "ASSINADO") {
        return res.status(400).json({
          message:
            "A cobrança da entrada só pode ser preparada após a assinatura do contrato.",
        });
      }

      const entrySchedule = contract.paymentSchedule.find(
        (item) => item.type === "ENTRADA"
      );

      if (!entrySchedule) {
        return res.status(400).json({
          message:
            "O contrato não possui entrada no cronograma financeiro contratado.",
        });
      }

      if (!entrySchedule.amountCents || entrySchedule.amountCents <= 0) {
        return res.status(400).json({
          message:
            "O valor da entrada no cronograma contratual é inválido.",
        });
      }

      const existingEntry = contract.billingCharges.find(
        (charge) =>
          charge.chargeType === "ENTRADA" &&
          charge.status !== "CANCELADA" &&
          charge.status !== "ERRO"
      );

      if (existingEntry) {
        return res.status(400).json({
          message:
            "A cobrança da entrada deste contrato já foi preparada.",
        });
      }

      // ContractPaymentSchedule.amountCents é a fonte canônica.
      // BillingCharge.amount é apenas o espelho legado em reais inteiros.
      const entryAmount = legacyReaisFromCents(
        entrySchedule.amountCents,
        "integer-reais"
      );

      /*
       * O cronograma original permanece imutável.
       * Se existir prorrogação ativa, a cobrança nasce
       * já com o vencimento vigente.
       */
      const {
        effectiveDueDate:
          entryEffectiveDueDate,
        activeExtension:
          entryActiveExtension,
      } =
        await getEffectiveContractPaymentDueDate(
          entrySchedule.id
        );

      const charge = await prisma.billingCharge.create({
        data: {
          protocolId: contract.protocolId,
          clientId: contract.clientId,
          contractId: contract.id,
          createdById: req.user?.id || null,

          ...createBillingChargePublicFields(),

          provider: "MANUAL",
          status: "AGUARDANDO_DOCUMENTO_FISCAL",
          chargeType: "ENTRADA",
          fiscalMode: "NOTA_FISCAL_ANTES",

          description:
            req.body?.description ||
            `Entrada referente ao contrato ${contract.contractNumber}`,

          amount: entryAmount,
          amountCents: assertPrismaIntCents(entrySchedule.amountCents),

          // O ORIGINAL continua no ContractPaymentSchedule.
          // Aqui usamos o vencimento atualmente vigente.
          dueDate: entryEffectiveDueDate,

          installmentNumber: 0,
          totalInstallments: 1,

          notes:
            req.body?.notes ||
            "Cobrança preparada a partir do cronograma financeiro contratado.",
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: true,
          fiscalDocuments: true,
        },
      });

      await createProposalHistory({
        protocolId: contract.protocolId,
        proposalId: contract.proposalId || null,
        eventType: "COBRANCA_ENTRADA_CRIADA",
        title: `Cobrança da entrada preparada para o contrato ${contract.contractNumber}`,
        description:
          "A cobrança da entrada foi preparada conforme o valor e o vencimento definidos no cronograma financeiro contratado.",
        senderName: req.user?.name || null,
        senderEmail: req.user?.email || null,
        createdById: req.user?.id || null,
        metadata: {
          billingChargeId: charge.id,
          contractId: contract.id,
          contractNumber: contract.contractNumber,
          contractPaymentScheduleId: entrySchedule.id,
          amountCents: entrySchedule.amountCents,
          amount: charge.amount,
          originalDueDate: entrySchedule.dueDate,
          dueDate: entryEffectiveDueDate,
          paymentDueDateExtensionId:
            entryActiveExtension?.id || null,
          status: charge.status,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "CREATE_ENTRY_BILLING_CHARGE",
          entity: "BillingCharge",
          entityId: String(charge.id),
          description: `Cobrança da entrada preparada conforme cronograma do contrato ${contract.contractNumber}.`,
          ipAddress: req.ip,
          metadata: safeJson({
            contractId: contract.id,
            contractNumber: contract.contractNumber,
            contractPaymentScheduleId: entrySchedule.id,
            amountCents: entrySchedule.amountCents,
            originalDueDate:
              entrySchedule.dueDate,
            dueDate:
              entryEffectiveDueDate,
            paymentDueDateExtensionId:
              entryActiveExtension?.id || null,
          }),
        },
      });

      return res.status(201).json(charge);
    } catch (error) {
      console.error("Erro ao preparar cobrança da entrada:", error);

      return res.status(500).json({
        message:
          error instanceof Error
            ? error.message
            : "Erro ao preparar cobrança da entrada.",
      });
    }
  }
);

app.post(
  "/contracts/:id/generate-installment-charges",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const contractId = Number(req.params.id);

      if (!contractId) {
        return res.status(400).json({
          message: "ID do contrato inválido.",
        });
      }

      const contract = await prisma.contract.findUnique({
        where: {
          id: contractId,
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          proposal: true,
          paymentSchedule: {
            orderBy: [
              { installmentNumber: "asc" },
              { dueDate: "asc" },
            ],
          },
          billingCharges: true,
        },
      });

      if (!contract) {
        return res.status(404).json({
          message: "Contrato não encontrado.",
        });
      }

      if (contract.status !== "ASSINADO") {
        return res.status(400).json({
          message:
            "As cobranças das parcelas só podem ser liberadas para contratos assinados.",
        });
      }

      const entryPaid = contract.billingCharges.some(
        (charge) =>
          charge.chargeType === "ENTRADA" &&
          charge.status === "PAGA"
      );

      if (!entryPaid) {
        return res.status(400).json({
          message:
            "A entrada precisa estar paga antes da liberação das cobranças das parcelas.",
        });
      }

      const installmentSchedule = contract.paymentSchedule.filter(
        (item) => item.type === "PARCELA"
      );

      if (installmentSchedule.length === 0) {
        return res.status(400).json({
          message:
            "O contrato não possui parcelas no cronograma financeiro contratado.",
        });
      }

      const existingInstallments = contract.billingCharges.filter(
        (charge) =>
          charge.chargeType === "PARCELA" &&
          charge.status !== "CANCELADA" &&
          charge.status !== "ERRO"
      );

      if (existingInstallments.length > 0) {
        return res.status(400).json({
          message:
            "As cobranças das parcelas deste contrato já foram preparadas.",
        });
      }

      const fiscalMode =
        req.body?.fiscalMode === "NOTA_FISCAL_ANTES"
          ? "NOTA_FISCAL_ANTES"
          : "RECIBO_POSTERIOR";

      /*
       * Prepara primeiro o plano completo de geração.
       * Nenhuma BillingCharge é criada nesta etapa.
       */
      const installmentPlan = [];

      for (const scheduleItem of installmentSchedule) {
        if (!scheduleItem.amountCents || scheduleItem.amountCents <= 0) {
          throw new Error(
            `Valor inválido no cronograma da parcela ${scheduleItem.installmentNumber}.`
          );
        }

        const {
          effectiveDueDate,
          activeExtension,
        } =
          await getEffectiveContractPaymentDueDate(
            scheduleItem.id
          );

        installmentPlan.push({
          scheduleItem,
          effectiveDueDate,
          activeExtension,
        });
      }

      /*
       * Criação atômica:
       *
       * - ou todas as parcelas são criadas;
       * - ou nenhuma é criada;
       * - faz nova verificação dentro da transação para
       *   evitar geração duplicada por requisições concorrentes.
       */
      const createdCharges =
        await prisma.$transaction(async (tx) => {
          const alreadyCreated =
            await tx.billingCharge.findFirst({
              where: {
                contractId: contract.id,
                chargeType: "PARCELA",
                status: {
                  notIn: [
                    "CANCELADA",
                    "ERRO",
                  ],
                },
              },
            });

          if (alreadyCreated) {
            throw new Error(
              "As cobranças das parcelas deste contrato já foram preparadas."
            );
          }

          const charges = [];

          for (const planItem of installmentPlan) {
            const {
              scheduleItem,
              effectiveDueDate,
              activeExtension,
            } = planItem;

            const charge =
              await tx.billingCharge.create({
                data: {
                  protocolId:
                    contract.protocolId,

                  clientId:
                    contract.clientId,

                  contractId:
                    contract.id,

                  createdById:
                    req.user?.id || null,

                  ...createBillingChargePublicFields(),

                  provider:
                    "MANUAL",

                  status:
                    fiscalMode ===
                    "NOTA_FISCAL_ANTES"
                      ? "AGUARDANDO_DOCUMENTO_FISCAL"
                      : "PRONTA_PARA_EMISSAO",

                  chargeType:
                    "PARCELA",

                  fiscalMode,

                  description:
                    `Parcela ${scheduleItem.installmentNumber}/${
                      scheduleItem.totalInstallments ||
                      installmentSchedule.length
                    } do contrato ${contract.contractNumber}`,

                  // amount é somente o espelho legado em reais inteiros.
                  amount:
                    legacyReaisFromCents(
                      scheduleItem.amountCents,
                      "integer-reais"
                    ),
                  amountCents:
                    assertPrismaIntCents(scheduleItem.amountCents),

                  /*
                   * BillingCharge recebe o vencimento vigente.
                   * ContractPaymentSchedule mantém o original.
                   */
                  dueDate:
                    effectiveDueDate,

                  installmentNumber:
                    scheduleItem.installmentNumber,

                  totalInstallments:
                    scheduleItem.totalInstallments ||
                    installmentSchedule.length,

                  notes:
                    req.body?.notes ||
                    "Cobrança preparada a partir do cronograma financeiro contratado.",
                },

                include: {
                  client: true,

                  protocol: {
                    include: {
                      serviceType: true,
                    },
                  },

                  contract: true,
                  fiscalDocuments: true,
                },
              });

            charges.push(charge);
          }

          return charges;
        });

      await createProposalHistory({
        protocolId: contract.protocolId,
        proposalId: contract.proposalId || null,
        eventType: "PARCELAS_GERADAS_APOS_ENTREGA",
        title: "Cobranças das parcelas liberadas",
        description:
          `Foram preparadas ${createdCharges.length} cobrança(s) exatamente conforme o cronograma financeiro do contrato ${contract.contractNumber}.`,
        senderName: req.user?.name || null,
        senderEmail: req.user?.email || null,
        createdById: req.user?.id || null,
        metadata: {
          contractId: contract.id,
          contractNumber: contract.contractNumber,
          fiscalMode,
          charges: createdCharges.map((charge) => ({
            id: charge.id,
            amount: charge.amount,
            amountCents: charge.amountCents,
            dueDate: charge.dueDate,
            installmentNumber: charge.installmentNumber,
            totalInstallments: charge.totalInstallments,
          })),
          schedule: installmentSchedule.map((item) => ({
            id: item.id,
            amountCents: item.amountCents,
            dueDate: item.dueDate,
            installmentNumber: item.installmentNumber,
            totalInstallments: item.totalInstallments,
          })),
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "GENERATE_INSTALLMENT_BILLING_CHARGES",
          entity: "Contract",
          entityId: String(contract.id),
          description: `Cobranças das parcelas liberadas conforme cronograma do contrato ${contract.contractNumber}.`,
          ipAddress: req.ip,
          metadata: safeJson({
            contractId: contract.id,
            contractNumber: contract.contractNumber,
            generatedCharges: createdCharges.length,
          }),
        },
      });

      return res.status(201).json({
        contractId: contract.id,
        protocolId: contract.protocolId,
        installmentQty: createdCharges.length,
        charges: createdCharges,
      });
    } catch (error) {
      console.error("Erro ao liberar cobranças das parcelas:", error);

      return res.status(500).json({
        message:
          error instanceof Error
            ? error.message
            : "Erro ao liberar cobranças das parcelas.",
      });
    }
  }
);

app.post(
  "/billing-charges/:id/select-fiscal-mode",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      const fiscalMode = String(req.body?.fiscalMode || "");

      if (!id) {
        return res.status(400).json({
          message: "ID da cobrança inválido.",
        });
      }

      if (
        fiscalMode !== "NOTA_FISCAL_ANTES" &&
        fiscalMode !== "RECIBO_POSTERIOR"
      ) {
        return res.status(400).json({
          message:
            "Modo fiscal inválido. Use NOTA_FISCAL_ANTES ou RECIBO_POSTERIOR.",
        });
      }

      const charge = await prisma.billingCharge.findUnique({
        where: { id },
        include: {
          client: true,
          protocol: true,
          contract: true,
          fiscalDocuments: true,
        },
      });

      if (!charge) {
        return res.status(404).json({
          message: "Cobrança não encontrada.",
        });
      }

      if (
        charge.status !== "AGUARDANDO_DOCUMENTO_FISCAL" &&
        charge.status !== "PRONTA_PARA_EMISSAO"
      ) {
        return res.status(400).json({
          message:
            "O modo fiscal só pode ser alterado antes da emissão da cobrança.",
        });
      }

      const hasPreInvoice = charge.fiscalDocuments.some(
        (document) =>
          document.status === "ANEXADO" &&
          document.type === "NOTA_FISCAL" &&
          document.moment === "PRE_COBRANCA"
      );

      const nextStatus =
        fiscalMode === "RECIBO_POSTERIOR" || hasPreInvoice
          ? "PRONTA_PARA_EMISSAO"
          : "AGUARDANDO_DOCUMENTO_FISCAL";

      const updated = await prisma.billingCharge.update({
        where: { id },
        data: {
          fiscalMode: fiscalMode as any,
          status: nextStatus,
          notes: req.body?.notes || charge.notes,
        },
        include: {
          client: true,
          protocol: true,
          contract: true,
          fiscalDocuments: {
            orderBy: {
              createdAt: "desc",
            },
          },
        },
      });

      await createProposalHistory({
        protocolId: charge.protocolId,
        proposalId: charge.contract?.proposalId || null,
        eventType: "MODO_FISCAL_COBRANCA_DEFINIDO",
        title:
          fiscalMode === "NOTA_FISCAL_ANTES"
            ? "Cobrança configurada para Nota Fiscal antes do pagamento"
            : "Cobrança configurada para recibo posterior ao pagamento",
        description:
          fiscalMode === "NOTA_FISCAL_ANTES"
            ? "A cobrança exigirá anexação da Nota Fiscal antes da emissão do boleto/Pix."
            : "A cobrança poderá ser emitida agora, com recibo a ser anexado após a confirmação do pagamento.",
        senderName: req.user?.name || null,
        senderEmail: req.user?.email || null,
        createdById: req.user?.id || null,
        metadata: {
          billingChargeId: charge.id,
          fiscalMode,
          nextStatus,
        },
      });

      return res.json(updated);
    } catch (error) {
      console.error("Erro ao definir modo fiscal:", error);

      return res.status(500).json({
        message: "Erro ao definir modo fiscal da cobrança.",
      });
    }
  }
);

app.post(
  "/billing-charges/:id/fiscal-documents",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  upload.single("file"),
  async (req: AuthRequest, res) => {
    try {
      const billingChargeId = Number(req.params.id);

      if (!billingChargeId) {
        return res.status(400).json({
          message: "ID da cobrança inválido.",
        });
      }

      if (!req.file) {
        return res.status(400).json({
          message: "Arquivo não enviado.",
        });
      }

      const charge = await prisma.billingCharge.findUnique({
        where: { id: billingChargeId },
        include: {
          contract: true,
          fiscalDocuments: true,
        },
      });

      if (!charge) {
        return res.status(404).json({
          message: "Cobrança não encontrada.",
        });
      }

const type = String(req.body?.type || "NOTA_FISCAL");
const moment = String(req.body?.moment || "PRE_COBRANCA");

if (
  !["NOTA_FISCAL", "RECIBO", "COMPROVANTE", "OUTRO"].includes(type)
) {
  return res.status(400).json({
    message: "Tipo de documento fiscal inválido.",
  });
}

if (!["PRE_COBRANCA", "POS_PAGAMENTO"].includes(moment)) {
  return res.status(400).json({
    message: "Momento do documento fiscal inválido.",
  });
}

const isReceiptAfterPayment =
  charge.status === "PAGA" &&
  charge.fiscalMode === "RECIBO_POSTERIOR" &&
  type === "RECIBO" &&
  moment === "POS_PAGAMENTO";

if (
  charge.status === "CANCELADA" ||
  charge.status === "VENCIDA" ||
  (charge.status === "PAGA" && !isReceiptAfterPayment)
) {
  return res.status(400).json({
    message:
      "Não é possível anexar documento fiscal nesta situação da cobrança. Para cobrança paga com recibo posterior, anexe um RECIBO no momento POS_PAGAMENTO.",
  });
}

      if (
        !["NOTA_FISCAL", "RECIBO", "COMPROVANTE", "OUTRO"].includes(type)
      ) {
        return res.status(400).json({
          message: "Tipo de documento fiscal inválido.",
        });
      }

      if (!["PRE_COBRANCA", "POS_PAGAMENTO"].includes(moment)) {
        return res.status(400).json({
          message: "Momento do documento fiscal inválido.",
        });
      }

      const documentAmountCents =
        req.body?.amountCents !== undefined && req.body?.amountCents !== ""
          ? requireCanonicalCents(
              parsePrismaCentsText(req.body.amountCents),
              "Valor do documento fiscal"
            )
          : req.body?.amount !== undefined && req.body?.amount !== ""
          ? reaisInputToCents(req.body.amount, "Valor legado do documento fiscal")
          : null;

      const document = await prisma.fiscalDocument.create({
        data: {
          protocolId: charge.protocolId,
          clientId: charge.clientId,
          contractId: charge.contractId,
          billingChargeId: charge.id,
          createdById: req.user?.id || null,

          type: type as any,
          moment: moment as any,
          status: "ANEXADO",

          number: req.body?.number || null,
          issuedAt: normalizeNullableDate(req.body?.issuedAt),
          amount:
            documentAmountCents !== null
              ? legacyReaisFromCents(documentAmountCents, "integer-reais")
              : null,
          amountCents: documentAmountCents,

          fileName: req.file.originalname,
          filePath: `/uploads/documents/${req.file.filename}`,
          mimeType: req.file.mimetype,
          size: req.file.size,

          notes: req.body?.notes || null,
        },
      });

      const hasPreInvoiceAfterUpload =
        type === "NOTA_FISCAL" && moment === "PRE_COBRANCA";

      let nextStatus = charge.status;

      if (
        charge.status === "AGUARDANDO_DOCUMENTO_FISCAL" &&
        (charge.fiscalMode === "RECIBO_POSTERIOR" || hasPreInvoiceAfterUpload)
      ) {
        nextStatus = "PRONTA_PARA_EMISSAO";
      }

      const updatedCharge = await prisma.billingCharge.update({
        where: { id: charge.id },
        data: {
          status: nextStatus,
        },
        include: {
          client: true,
          protocol: true,
          contract: true,
          fiscalDocuments: {
            orderBy: {
              createdAt: "desc",
            },
          },
        },
      });

      await createProposalHistory({
        protocolId: charge.protocolId,
        proposalId: charge.contract?.proposalId || null,
        eventType:
          type === "NOTA_FISCAL"
            ? "NOTA_FISCAL_ANEXADA"
            : type === "RECIBO"
            ? "RECIBO_ANEXADO"
            : "DOCUMENTO_FISCAL_ANEXADO",
        title:
          type === "NOTA_FISCAL"
            ? "Nota Fiscal anexada à cobrança"
            : type === "RECIBO"
            ? "Recibo anexado à cobrança"
            : "Documento fiscal anexado à cobrança",
        description: `Documento ${req.file.originalname} anexado à cobrança da entrada.`,
        senderName: req.user?.name || null,
        senderEmail: req.user?.email || null,
        createdById: req.user?.id || null,
        metadata: {
          billingChargeId: charge.id,
          fiscalDocumentId: document.id,
          type,
          moment,
          number: document.number,
          amount: document.amount,
          amountCents: document.amountCents,
          nextStatus,
        },
      });

      return res.status(201).json({
        document,
        charge: updatedCharge,
      });
    } catch (error) {
      console.error("Erro ao anexar documento fiscal:", error);

      return res.status(500).json({
        message: "Erro ao anexar documento fiscal.",
      });
    }
  }
);

app.post(
  "/billing-charges/:id/emit",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID da cobrança inválido.",
        });
      }

      const charge = await prisma.billingCharge.findUnique({
        where: { id },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: true,
          fiscalDocuments: true,
        },
      });

      if (!charge) {
        return res.status(404).json({
          message: "Cobrança não encontrada.",
        });
      }

      if (charge.status === "EMITIDA" || charge.status === "ENVIADA") {
        if (charge.txid && charge.pixCopyPaste) {
          return res.json(charge);
        }

        return res.status(400).json({
          message:
            "Esta cobrança já está emitida, mas está sem dados Pix completos. Verifique o histórico ou gere uma nova cobrança.",
        });
      }

      if (charge.status !== "PRONTA_PARA_EMISSAO") {
        return res.status(400).json({
          message:
            "A cobrança ainda não está pronta para emissão. Anexe a Nota Fiscal ou selecione recibo posterior.",
        });
      }

      if (charge.fiscalMode === "NOTA_FISCAL_ANTES") {
        const hasPreInvoice = charge.fiscalDocuments.some(
          (document) =>
            document.status === "ANEXADO" &&
            document.type === "NOTA_FISCAL" &&
            document.moment === "PRE_COBRANCA"
        );

        if (!hasPreInvoice) {
          return res.status(400).json({
            message:
              "Para este modo fiscal, anexe a Nota Fiscal antes de emitir a cobrança.",
          });
        }
      }

      let amountInCents: number;

      try {
        amountInCents = billingChargeAmountToCents(charge);
      } catch (moneyError) {
        const status = moneyError instanceof AmbiguousMoneyError ? 409 : 400;
        return res.status(status).json({
          code: moneyError instanceof AmbiguousMoneyError
            ? moneyError.code
            : "INVALID_MONEY_VALUE",
          message: moneyError instanceof Error
            ? moneyError.message
            : "O valor da cobrança é inválido.",
        });
      }

      const txid = generateBillingChargeTxid(charge.id);

const description =
  charge.chargeType === "PARCELA"
    ? `Parcela ${charge.installmentNumber || ""} ${charge.contract?.contractNumber || ""} ${charge.protocol.protocolNumber}`.trim()
    : `Entrada ${charge.contract?.contractNumber || ""} ${charge.protocol.protocolNumber}`.trim();

/*
 * Toda BillingCharge vinculada a contrato possui vencimento
 * contratual e deve ser emitida como Pix com vencimento /cobv.
 *
 * Isso vale tanto para ENTRADA quanto para PARCELA.
 *
 * AVULSA continua podendo utilizar Pix imediato /cob.
 */
const isContractDueCharge =
  Boolean(charge.contractId) &&
  (
    charge.chargeType === "ENTRADA" ||
    charge.chargeType === "PARCELA"
  );

if (
  isContractDueCharge &&
  !charge.client.cpfCnpj
) {
  return res.status(400).json({
    message:
      "Para emitir cobrança contratual com vencimento, o cliente precisa ter CPF/CNPJ cadastrado.",
  });
}

const bbResult =
  isContractDueCharge
    ? await createBbPixDueCharge({
        txid,
        amountInCents,
        debtorName:
          charge.client.name,
        debtorCpfCnpj:
          charge.client.cpfCnpj || null,
        description,
        dueDate:
          charge.dueDate,
      })
    : await createBbPixCharge({
        txid,
        amountInCents,
        debtorName:
          charge.client.name,
        debtorCpfCnpj:
          charge.client.cpfCnpj || null,
        description,
        expirationSeconds:
          Number(
            process.env.BB_PIX_EXPIRATION_SECONDS ||
            86400
          ),
      });

      const publicChargeUrl = getChargePublicUrl(charge);

      const updated = await prisma.billingCharge.update({
        where: { id: charge.id },
        data: {
          provider: "BANCO_DO_BRASIL",
          status: "EMITIDA",

          externalId: bbResult.txid || txid,
          nossoNumero: null,
          txid: bbResult.txid || txid,

          pixKey: bbResult.chave || process.env.BB_PIX_KEY || null,
          pixCopyPaste: bbResult.pixCopiaECola || null,
          pixQrCode: bbResult.location || null,

          boletoUrl: publicChargeUrl,
          linhaDigitavel: null,
          barcode: null,

rawRequest: safeJson({
  provider: "BANCO_DO_BRASIL",
  providerEnv: getBbProviderEnv(),
  txid,
  chargeType: charge.chargeType || "ENTRADA",
  amount: charge.amount,
  amountInCents,
  debtorName: charge.client.name,
  debtorCpfCnpj: charge.client.cpfCnpj || null,
  description,
  dueDate: charge.dueDate,
  expirationSeconds:
    isContractDueCharge
      ? null
      : Number(
          process.env.BB_PIX_EXPIRATION_SECONDS ||
          172800
        ),
}),
          rawResponse: safeJson(bbResult),
          errorMessage: null,
        },
        include: {
          client: true,
          protocol: true,
          contract: true,
          fiscalDocuments: {
            orderBy: {
              createdAt: "desc",
            },
          },
        },
      });

await createProposalHistory({
  protocolId: charge.protocolId,
  proposalId: charge.contract?.proposalId || null,
  eventType:
    charge.chargeType === "PARCELA"
      ? "PARCELA_EMITIDA_BB_PIX_VENCIMENTO"
      : "COBRANCA_EMITIDA_BB_PIX",
  title:
    charge.chargeType === "PARCELA"
      ? `Parcela ${charge.installmentNumber || ""} emitida via Pix com vencimento Banco do Brasil`
      : "Cobrança da entrada emitida via Pix Banco do Brasil",
  description:
    charge.chargeType === "PARCELA"
      ? "A parcela do saldo foi emitida via Pix com vencimento pela API do Banco do Brasil."
      : "A cobrança da entrada foi emitida via API Pix do Banco do Brasil.",
  senderName: req.user?.name || null,
  senderEmail: req.user?.email || null,
  createdById: req.user?.id || null,
  metadata: {
    billingChargeId: charge.id,
    provider: "BANCO_DO_BRASIL",
    providerEnv: getBbProviderEnv(),
    chargeType: charge.chargeType || "ENTRADA",
    installmentNumber: charge.installmentNumber,
    totalInstallments: charge.totalInstallments,
    txid: updated.txid,
    amount: charge.amount,
    amountCents: charge.amountCents,
    dueDate: charge.dueDate,
    pixLocation: updated.pixQrCode,
  },
});

await prisma.auditLog.create({
  data: {
    userId: req.user?.id || null,
    userName: req.user?.name || null,
    userEmail: req.user?.email || null,
    userRole: req.user?.role || null,
    action:
      charge.chargeType === "PARCELA"
        ? "EMIT_BB_PIX_DUE_INSTALLMENT_CHARGE"
        : "EMIT_BB_PIX_BILLING_CHARGE",
    entity: "BillingCharge",
    entityId: String(charge.id),
    description:
      charge.chargeType === "PARCELA"
        ? `Parcela da cobrança #${charge.id} emitida via Pix com vencimento Banco do Brasil.`
        : `Cobrança #${charge.id} emitida via Pix Banco do Brasil.`,
    ipAddress: req.ip,
    metadata: safeJson({
      providerEnv: getBbProviderEnv(),
      chargeType: charge.chargeType || "ENTRADA",
      installmentNumber: charge.installmentNumber,
      txid: updated.txid,
      pixLocation: updated.pixQrCode,
    }),
  },
});

      return res.json(updated);
} catch (error: any) {
      console.error("Erro ao emitir cobrança BB Pix:", {
        message: error?.message,
        status: error?.response?.status,
        data: error?.response?.data,
        headers: error?.response?.headers,
      });

      const id = Number(req.params.id);

      if (id) {
        await prisma.billingCharge
          .update({
            where: { id },
            data: {
              status: "ERRO",
              errorMessage:
                error?.response?.data?.detail ||
                error?.response?.data?.message ||
                error?.response?.data?.title ||
                error?.response?.data ||
                error?.message ||
                "Erro ao emitir cobrança Pix pelo Banco do Brasil.",
              rawResponse: safeJson({
                action: "EMIT_PIX_ERROR",
                status: error?.response?.status,
                data: error?.response?.data,
                headers: error?.response?.headers,
              }),
            },
          })
          .catch(() => null);
      }

      return res.status(500).json({
        message:
          error?.response?.data?.detail ||
          error?.response?.data?.message ||
          error?.response?.data?.title ||
          error?.response?.data ||
          error?.message ||
          "Erro ao emitir cobrança Pix pelo Banco do Brasil.",
      });
    }
  }
);

app.post(
  "/billing-charges/:id/reissue-pix",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID da cobrança inválido.",
        });
      }

      const charge = await prisma.billingCharge.findUnique({
        where: { id },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: true,
          fiscalDocuments: {
            orderBy: {
              createdAt: "desc",
            },
          },
        },
      });

      if (!charge) {
        return res.status(404).json({
          message: "Cobrança não encontrada.",
        });
      }

      if (charge.status === "PAGA") {
        return res.status(400).json({
          message: "Não é possível reemitir Pix de uma cobrança já paga.",
        });
      }

      if (charge.status === "CANCELADA") {
        return res.status(400).json({
          message: "Não é possível reemitir Pix de uma cobrança cancelada.",
        });
      }

      if (
        charge.status !== "EMITIDA" &&
        charge.status !== "ENVIADA" &&
        charge.status !== "VENCIDA" &&
        charge.status !== "ERRO"
      ) {
        return res.status(400).json({
          message:
            "A cobrança precisa estar emitida, enviada, vencida ou com erro para reemissão do Pix.",
        });
      }

      let amountInCents: number;

      try {
        amountInCents = billingChargeAmountToCents(charge);
      } catch (moneyError) {
        const status = moneyError instanceof AmbiguousMoneyError ? 409 : 400;
        return res.status(status).json({
          code: moneyError instanceof AmbiguousMoneyError
            ? moneyError.code
            : "INVALID_MONEY_VALUE",
          message: moneyError instanceof Error
            ? moneyError.message
            : "O valor da cobrança é inválido.",
        });
      }

      const previousTxid = charge.txid || null;
      const previousPixCopyPaste = charge.pixCopyPaste || null;
      const previousPixQrCode = charge.pixQrCode || null;

      const txid = generateBillingChargeReissueTxid(charge.id);

      const description =
        charge.chargeType === "PARCELA"
          ? `Parcela ${charge.installmentNumber || ""} ${
              charge.contract?.contractNumber || ""
            } ${charge.protocol.protocolNumber}`.trim()
          : `Entrada ${charge.contract?.contractNumber || ""} ${
              charge.protocol.protocolNumber
            }`.trim();

      const isContractDueCharge =
        Boolean(charge.contractId) &&
        (
          charge.chargeType === "ENTRADA" ||
          charge.chargeType === "PARCELA"
        );

      if (
        isContractDueCharge &&
        !charge.client.cpfCnpj
      ) {
        return res.status(400).json({
          message:
            "Para reemitir cobrança contratual com vencimento, o cliente precisa ter CPF/CNPJ cadastrado.",
        });
      }

      const bbResult =
        isContractDueCharge
          ? await createBbPixDueCharge({
              txid,
              amountInCents,
              debtorName:
                charge.client.name,
              debtorCpfCnpj:
                charge.client.cpfCnpj || null,
              description,
              dueDate:
                charge.dueDate,
            })
          : await createBbPixCharge({
              txid,
              amountInCents,
              debtorName:
                charge.client.name,
              debtorCpfCnpj:
                charge.client.cpfCnpj || null,
              description,
              expirationSeconds:
                Number(
                  process.env.BB_PIX_EXPIRATION_SECONDS ||
                  86400
                ),
            });

      const publicChargeUrl = getChargePublicUrl(charge);

      const updated = await prisma.billingCharge.update({
        where: { id: charge.id },
        data: {
          provider: "BANCO_DO_BRASIL",
          status: charge.status === "ENVIADA" ? "ENVIADA" : "EMITIDA",

          externalId: bbResult.txid || txid,
          txid: bbResult.txid || txid,

          pixKey: bbResult.chave || process.env.BB_PIX_KEY || null,
          pixCopyPaste: bbResult.pixCopiaECola || null,
          pixQrCode: bbResult.location || null,

          boletoUrl: publicChargeUrl,
          linhaDigitavel: null,
          barcode: null,

          rawRequest: safeJson({
            provider: "BANCO_DO_BRASIL",
            providerEnv: getBbProviderEnv(),
            action: "REISSUE_PIX",
            previousTxid,
            txid,
            chargeType: charge.chargeType || "ENTRADA",
            amount: charge.amount,
            amountInCents,
            debtorName: charge.client.name,
            debtorCpfCnpj: charge.client.cpfCnpj || null,
            description,
            dueDate: charge.dueDate,
            expirationSeconds:
              isContractDueCharge
                ? null
                : Number(
                    process.env.BB_PIX_EXPIRATION_SECONDS ||
                    86400
                  ),
          }),

          rawResponse: safeJson({
            action: "REISSUE_PIX",
            previous: {
              txid: previousTxid,
              pixCopyPaste: previousPixCopyPaste,
              pixQrCode: previousPixQrCode,
            },
            current: bbResult,
          }),

          errorMessage: null,
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: true,
          fiscalDocuments: {
            orderBy: {
              createdAt: "desc",
            },
          },
        },
      });

      await createProposalHistory({
        protocolId: charge.protocolId,
        proposalId: charge.contract?.proposalId || null,
        eventType: "COBRANCA_PIX_REEMITIDA",
        title: "Cobrança Pix reemitida",
        description:
          "A cobrança Pix foi reemitida via API Pix do Banco do Brasil, gerando novo TXID e novo QR Code.",
        senderName: req.user?.name || null,
        senderEmail: req.user?.email || null,
        createdById: req.user?.id || null,
        metadata: {
          billingChargeId: charge.id,
          provider: "BANCO_DO_BRASIL",
          providerEnv: getBbProviderEnv(),
          previousTxid,
          newTxid: updated.txid,
          chargeType: updated.chargeType,
          amount: charge.amount,
          amountCents: charge.amountCents,
          dueDate: charge.dueDate,
          pixLocation: updated.pixQrCode,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "REISSUE_BB_PIX_BILLING_CHARGE",
          entity: "BillingCharge",
          entityId: String(charge.id),
          description: `Pix da cobrança #${charge.id} reemitido via Banco do Brasil.`,
          ipAddress: req.ip,
          metadata: safeJson({
            providerEnv: getBbProviderEnv(),
            previousTxid,
            newTxid: updated.txid,
            chargeType: updated.chargeType,
            pixLocation: updated.pixQrCode,
          }),
        },
      });

      return res.json(updated);
    } catch (error: any) {
      console.error("Erro ao reemitir cobrança BB Pix:", {
        message: error?.message,
        status: error?.response?.status,
        data: error?.response?.data,
        headers: error?.response?.headers,
      });

      const id = Number(req.params.id);

      if (id) {
        await prisma.billingCharge
          .update({
            where: { id },
            data: {
              status: "ERRO",
              errorMessage:
                error?.response?.data?.detail ||
                error?.response?.data?.message ||
                error?.response?.data?.title ||
                (typeof error?.response?.data === "string"
                  ? error.response.data
                  : null) ||
                error?.message ||
                "Erro ao reemitir cobrança Pix pelo Banco do Brasil.",
              rawResponse: safeJson({
                action: "REISSUE_PIX_ERROR",
                status: error?.response?.status,
                data: error?.response?.data,
                headers: error?.response?.headers,
              }),
            },
          })
          .catch(() => null);
      }

      return res.status(500).json({
        message:
          error?.response?.data?.detail ||
          error?.response?.data?.message ||
          error?.response?.data?.title ||
          (typeof error?.response?.data === "string"
            ? error.response.data
            : null) ||
          error?.message ||
          "Erro ao reemitir cobrança Pix pelo Banco do Brasil.",
        bbError: error?.response?.data || null,
      });
    }
  }
);

app.post(
  "/billing-charges/:id/send",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID da cobrança inválido.",
        });
      }

      const charge = await prisma.billingCharge.findUnique({
        where: { id },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: true,
          fiscalDocuments: {
            orderBy: {
              createdAt: "desc",
            },
          },
        },
      });

      if (!charge) {
        return res.status(404).json({
          message: "Cobrança não encontrada.",
        });
      }

      if (charge.status !== "EMITIDA" && charge.status !== "ENVIADA") {
        return res.status(400).json({
          message:
            "A cobrança precisa estar emitida antes de ser enviada ao cliente.",
        });
      }

      if (!charge.client.email) {
        return res.status(400).json({
          message: "O cliente não possui e-mail cadastrado.",
        });
      }

      const settings = await getSmtpSettings();
      const company = await getCompanySettings();
      const transporter = await createTransporterFromSettings();

      if (!transporter) {
        throw new Error(
          "SMTP não configurado para envio de cobrança. Verifique as configurações SMTP."
        );
      }

      const publicBaseUrl = getBillingPublicBaseUrl();
      const chargeUrl = `${publicBaseUrl}/cobranca/${charge.id}`;

      const chargeStageLabel = getBillingChargeStageLabel(charge);
      const chargeEmailTitle = getBillingChargeEmailTitle(charge);
      const chargePaymentPurpose = getBillingChargePaymentPurpose(charge);

      const fiscalInfo =
        charge.fiscalMode === "NOTA_FISCAL_ANTES"
          ? "A Nota Fiscal referente a esta cobrança já foi registrada pela empresa."
          : "O recibo será disponibilizado após a confirmação do pagamento.";

      const html = `
        <div style="font-family:Arial,sans-serif;background:#f4f7f5;padding:24px;">
          <div style="max-width:760px;margin:0 auto;background:#ffffff;border-radius:20px;overflow:hidden;border:1px solid #dbe7df;">
            <div style="background:#123c32;color:#ffffff;padding:24px;">
              <h1 style="margin:0;font-size:24px;">${chargeEmailTitle}</h1>
              <p style="margin:8px 0 0;color:#d8f3e5;">
                ${company.companyName || "AMAZONIKA Engenharia & Meio Ambiente"}
              </p>
            </div>

            <div style="padding:26px;color:#1f2937;">
              <p>Prezado(a) <strong>${charge.client.name}</strong>,</p>

              <p style="line-height:1.6;">
                ${chargePaymentPurpose}
              </p>

              <div style="background:#f8fbf9;border:1px solid #dfe7e2;border-radius:16px;padding:18px;margin:18px 0;">
                <p><strong>Protocolo:</strong> ${charge.protocol.protocolNumber}</p>
                <p><strong>Serviço:</strong> ${charge.protocol.serviceType.name}</p>
                <p><strong>Descrição:</strong> ${charge.description}</p>
                <p><strong>Valor:</strong> ${formatCurrencyBRFromCents(
                  requireCanonicalCents(
                    charge.amountCents,
                    "Valor da cobrança para e-mail"
                  )
                )}</p>
                <p><strong>Vencimento:</strong> ${formatDueDateBR(charge.dueDate)}</p>
                <p><strong>Documento fiscal:</strong> ${fiscalInfo}</p>
              </div>

              <div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:16px;padding:18px;margin:18px 0;">
                <p style="margin:0 0 8px;"><strong>PIX copia e cola:</strong></p>
                <p style="word-break:break-all;font-size:13px;color:#7c2d12;">
                  ${charge.pixCopyPaste || "Pix ainda não disponível."}
                </p>

${
  charge.linhaDigitavel
    ? `
      <p style="margin:14px 0 8px;"><strong>Linha digitável do boleto:</strong></p>
      <p style="word-break:break-all;font-size:13px;color:#7c2d12;">
        ${charge.linhaDigitavel}
      </p>
    `
    : `
      <p style="margin:14px 0 0;font-size:13px;color:#7c2d12;">
        Esta cobrança foi emitida via Pix dinâmico Banco do Brasil.
      </p>
    `
}
              </div>

              <p style="text-align:center;margin:28px 0;">
                <a href="${chargeUrl}" target="_blank"
                  style="display:inline-block;background:#123c32;color:#ffffff;text-decoration:none;padding:14px 24px;border-radius:999px;font-weight:bold;">
                  Abrir cobrança
                </a>
              </p>

              <p style="font-size:13px;color:#64748b;line-height:1.5;">
                Caso o botão não funcione, copie e cole este link no navegador:<br>
                ${chargeUrl}
              </p>
            </div>
          </div>
        </div>
      `;

      const info = await transporter.sendMail({
        from: settings.smtpFrom,
        to: charge.client.email,
        subject: `${chargeEmailTitle} — ${charge.protocol.protocolNumber}`,
        html,
        attachments: getEmailImageAttachments(),
      });

      const updated = await prisma.billingCharge.update({
        where: { id: charge.id },
        data: {
          status: "ENVIADA",
          sentToClientAt: new Date(),
        },
        include: {
          client: true,
          protocol: true,
          contract: true,
          fiscalDocuments: {
            orderBy: {
              createdAt: "desc",
            },
          },
        },
      });

      await createProposalHistory({
        protocolId: charge.protocolId,
        proposalId: charge.contract?.proposalId || null,
        eventType: "COBRANCA_ENVIADA",
        title: `${chargeEmailTitle} enviada ao cliente`,
        description: `A cobrança da ${chargeStageLabel} foi enviada por e-mail para ${charge.client.email}.`,
        recipient: charge.client.email,
        senderName: req.user?.name || null,
        senderEmail: req.user?.email || null,
        createdById: req.user?.id || null,
        metadata: {
          billingChargeId: charge.id,
          messageId: info.messageId,
          accepted: info.accepted,
          rejected: info.rejected,
          chargeUrl,
        },
      });

      return res.json({
        ...updated,
        chargeUrl,
        email: {
          messageId: info.messageId,
          accepted: info.accepted,
          rejected: info.rejected,
        },
      });
    } catch (error) {
      console.error("Erro ao enviar cobrança:", error);

      return res.status(500).json({
        message:
          error instanceof Error
            ? error.message
            : "Erro ao enviar cobrança.",
      });
    }
  }
);

async function generateReceiptPdfForBillingCharge(
  charge: any,
  legacyClassification: "LEGACY_CONFIRMED" | "AMBIGUOUS" = "AMBIGUOUS"
): Promise<{
  fileName: string;
  filePath: string;
  publicPath: string;
}> {
  // Validate payment provenance before creating any file or loading dependencies.
  const paidAmountCents = resolveReceiptPaidAmountCents({
    paidAmountCents: charge.paidAmountCents,
    paidAmountReais: charge.paidAmount,
    legacyClassification,
  });

  const company = await getCompanySettings();

  const outputDir = path.join(process.cwd(), "uploads", "documents");
  fs.mkdirSync(outputDir, { recursive: true });

  const receiptNumber = `REC-${String(charge.id).padStart(6, "0")}`;
  const fileName = `${receiptNumber}-cobranca-${charge.id}.pdf`;
  const filePath = path.join(outputDir, fileName);
  const publicPath = `/uploads/documents/${fileName}`;

  const doc = new PDFDocument({
    size: "A4",
    margins: {
      top: 56,
      bottom: 56,
      left: 56,
      right: 56,
    },
  });

  const stream = fs.createWriteStream(filePath);
  doc.pipe(stream);

  const paidAt = charge.paidAt || new Date();

  const formatDateBR = (value: Date | string | null | undefined) => {
    if (!value) return "-";

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) return "-";

    return new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Belem",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    }).format(date);
  };

  const companyLine = [
    company.companyAddress,
    company.companyCity,
    company.companyState,
    company.companyZipCode ? `CEP ${company.companyZipCode}` : "",
  ]
    .filter(Boolean)
    .join(" - ");

  doc
    .font("Helvetica-Bold")
    .fontSize(18)
    .fillColor("#123c32")
    .text(company.companyLegalName || "AMAZONIKA Engenharia & Meio Ambiente", {
      align: "center",
    });

  doc
    .moveDown(0.4)
    .font("Helvetica")
    .fontSize(10)
    .fillColor("#374151")
    .text(`CNPJ: ${company.companyCnpj || "-"}`, { align: "center" });

  if (companyLine) {
    doc.text(companyLine, { align: "center" });
  }

  if (company.companyEmail || company.companyPhone || company.companyWhatsapp) {
    doc.text(
      [company.companyEmail, company.companyPhone, company.companyWhatsapp]
        .filter(Boolean)
        .join(" | "),
      { align: "center" }
    );
  }

  doc.moveDown(2);

  doc
    .font("Helvetica-Bold")
    .fontSize(22)
    .fillColor("#111827")
    .text("RECIBO DE PAGAMENTO", { align: "center" });

  doc
    .moveDown(0.5)
    .font("Helvetica-Bold")
    .fontSize(12)
    .fillColor("#123c32")
    .text(receiptNumber, { align: "center" });

  doc.moveDown(2);

doc
  .font("Helvetica")
  .fontSize(12)
  .fillColor("#111827")
  .text(
    `Recebemos de ${charge.client?.name || "-"}, inscrito(a) no CPF/CNPJ ${
      charge.client?.cpfCnpj || "-"
    }, a importância de ${formatCurrencyBRFromCents(
        paidAmountCents,
        "Valor do recibo"
      )}, referente ao pagamento da ${getBillingChargeStageLabel(
        charge
      )} vinculada ao contrato ${
      charge.contract?.contractNumber || "-"
    } e ao protocolo ${
      charge.protocol?.protocolNumber || "-"
    }, correspondente ao serviço ${
      charge.protocol?.serviceType?.name || "-"
    }.`,
    {
      align: "justify",
      lineGap: 4,
    }
  );

  doc.moveDown(1.5);

  doc
    .font("Helvetica")
    .fontSize(12)
    .text(`Descrição da cobrança: ${charge.description || "-"}`, {
      lineGap: 4,
    });

  doc.text(`Data do pagamento: ${formatDateBR(paidAt)}`, { lineGap: 4 });
  doc.text(`Valor recebido: ${formatCurrencyBRFromCents(
    paidAmountCents,
    "Valor recebido"
  )}`, {
    lineGap: 4,
  });

  if (charge.txid) {
    doc.text(`TXID: ${charge.txid}`, { lineGap: 4 });
  }

  doc.moveDown(3);

  doc
    .font("Helvetica")
    .fontSize(12)
    .text(`${company.companyCity || "Macapá"}-${company.companyState || "AP"}, ${formatDateBR(new Date())}.`, {
      align: "right",
    });

  doc.moveDown(4);

  const signatureY = doc.y;

  doc
    .moveTo(160, signatureY)
    .lineTo(435, signatureY)
    .strokeColor("#111827")
    .lineWidth(0.8)
    .stroke();

  doc
    .moveDown(0.4)
    .font("Helvetica-Bold")
    .fontSize(11)
    .fillColor("#111827")
    .text(company.companyLegalName || "AMAZONIKA Engenharia & Meio Ambiente", {
      align: "center",
    });

  doc
    .font("Helvetica")
    .fontSize(10)
    .fillColor("#374151")
    .text(`CNPJ: ${company.companyCnpj || "-"}`, { align: "center" });

  doc.moveDown(2);

  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor("#64748b")
    .text(
      "Este recibo foi gerado eletronicamente pelo sistema interno da AMAZONIKA Engenharia & Meio Ambiente após confirmação do pagamento.",
      {
        align: "center",
      }
    );

  doc.end();

  await new Promise<void>((resolve, reject) => {
    stream.on("finish", () => resolve());
    stream.on("error", reject);
  });

  return {
    fileName,
    filePath,
    publicPath,
  };
}

app.post(
  "/billing-charges/:id/cancel-bb",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const id =
        Number(req.params.id);

      if (
        !Number.isInteger(id) ||
        id <= 0
      ) {
        return res.status(400).json({
          code:
            "INVALID_BILLING_CHARGE_ID",
          message:
            "ID da cobrança inválido.",
        });
      }

      const reason =
        typeof req.body?.reason === "string"
          ? req.body.reason.trim()
          : "";

      if (!reason) {
        return res.status(400).json({
          code:
            "BB_CHARGE_CANCELLATION_REASON_REQUIRED",
          message:
            "Informe o motivo do cancelamento da cobrança.",
        });
      }

      const charge =
        await prisma.billingCharge.findUnique({
          where: {
            id,
          },

          include: {
            financialTransaction:
              true,
          },
        });

      if (!charge) {
        return res.status(404).json({
          code:
            "BILLING_CHARGE_NOT_FOUND",
          message:
            "Cobrança não encontrada.",
        });
      }

      /*
       * Este endpoint pertence ao Financeiro V2.
       */
      if (
        !charge.financialTransactionId ||
        !charge.financialTransaction
      ) {
        return res.status(409).json({
          code:
            "FINANCIAL_TRANSACTION_LINK_REQUIRED",
          message:
            "Esta cobrança não está vinculada a um lançamento do Financeiro V2.",
        });
      }

      if (
        charge.provider !==
        "BANCO_DO_BRASIL"
      ) {
        return res.status(409).json({
          code:
            "BB_CHARGE_PROVIDER_REQUIRED",
          message:
            "Esta cobrança não pertence ao Banco do Brasil.",
        });
      }

      /*
       * Idempotência:
       * se a baixa bancária/local já foi concluída
       * anteriormente, não incrementamos novamente a revisão.
       */
      if (
        charge.status === "CANCELADA" &&
        charge.financialTransaction.status ===
          "PENDENTE"
      ) {
        return res.json({
          cancelled: true,
          alreadyCancelled: true,
          bbStatus:
            charge.financialTransaction
              .chargeStatus ||
            "REMOVIDA_PELO_USUARIO_RECEBEDOR",
          billingCharge:
            charge,
          financialTransaction:
            charge.financialTransaction,
        });
      }

      if (
        charge.status === "PAGA" ||
        charge.financialTransaction.status ===
          "PAGO"
      ) {
        return res.status(409).json({
          code:
            "PAID_CHARGE_CANNOT_BE_CANCELLED",
          message:
            "Uma cobrança paga não pode ser cancelada.",
        });
      }

      if (
        charge.financialTransaction.status ===
        "CANCELADO"
      ) {
        return res.status(409).json({
          code:
            "FINANCIAL_TRANSACTION_ALREADY_CANCELLED",
          message:
            "O lançamento financeiro já está cancelado.",
        });
      }

      if (!charge.txid) {
        return res.status(409).json({
          code:
            "BB_TXID_REQUIRED_FOR_CANCELLATION",
          message:
            "A cobrança não possui TXID do Banco do Brasil.",
        });
      }

      if (
        charge.pixRevision >= 99
      ) {
        return res.status(409).json({
          code:
            "BB_PIX_REVISION_LIMIT_REACHED",
          message:
            "A cobrança atingiu o limite de revisões Pix permitido.",
        });
      }

      /*
       * 1. Consulta o estado real no Banco do Brasil.
       */
      let currentBbCharge: any;

      try {
        currentBbCharge =
          await getBbPixDueCharge(
            charge.txid
          );
      } catch (error: any) {
        console.error(
          "Erro ao consultar CobV BB antes do cancelamento:",
          {
            billingChargeId:
              charge.id,
            txid:
              charge.txid,
            status:
              error?.response?.status,
            data:
              error?.response?.data,
          }
        );

        return res.status(502).json({
          code:
            "BB_CHARGE_CANCELLATION_PRECHECK_FAILED",
          message:
            "Não foi possível consultar a cobrança no Banco do Brasil. Nenhuma alteração local foi realizada.",
        });
      }

      let bbStatus =
        String(
          currentBbCharge?.status ||
          ""
        ).toUpperCase();

      /*
       * Se o BB já registrou pagamento,
       * o cancelamento é proibido.
       */
      if (
        bbStatus ===
        "CONCLUIDA"
      ) {
        return res.status(409).json({
          code:
            "BB_CHARGE_ALREADY_PAID",
          bbStatus,
          message:
            "O Banco do Brasil informa esta cobrança como CONCLUIDA. Utilize a conciliação do BB para confirmar o pagamento.",
        });
      }

      let bankResponse =
        currentBbCharge;

      /*
       * CobV ainda ativa:
       * remove primeiro no banco.
       */
      if (
        bbStatus ===
        "ATIVA"
      ) {
        try {
          bankResponse =
            await removeBbPixDueCharge(
              charge.txid
            );
        } catch (error: any) {
          console.error(
            "Erro ao remover CobV BB:",
            {
              billingChargeId:
                charge.id,
              txid:
                charge.txid,
              status:
                error?.response?.status,
              data:
                error?.response?.data,
            }
          );

          return res.status(502).json({
            code:
              "BB_CHARGE_REMOVAL_FAILED",
            message:
              "O Banco do Brasil não confirmou a remoção da cobrança. Nenhuma alteração local foi realizada.",
          });
        }

        bbStatus =
          String(
            bankResponse?.status ||
            ""
          ).toUpperCase();
      }

      /*
       * Só aceitamos como removida a situação oficial
       * retornada pelo BB para remoção pelo recebedor.
       */
      if (
        bbStatus !==
        "REMOVIDA_PELO_USUARIO_RECEBEDOR"
      ) {
        return res.status(409).json({
          code:
            "BB_CHARGE_CANCELLATION_STATUS_BLOCKED",
          bbStatus:
            bbStatus ||
            null,
          message:
            bbStatus
              ? `A cobrança está com status ${bbStatus} no Banco do Brasil e não pode ser cancelada administrativamente.`
              : "O Banco do Brasil não retornou um status válido para a cobrança.",
        });
      }

      /*
       * 2. Somente após confirmação bancária:
       *    atualiza o estado local atomicamente.
       */
      const result =
        await prisma.$transaction(
          async (tx) => {
            const current =
              await tx.billingCharge.findUnique({
                where: {
                  id:
                    charge.id,
                },

                include: {
                  financialTransaction:
                    true,
                },
              });

            if (
              !current ||
              !current.financialTransactionId ||
              !current.financialTransaction
            ) {
              throw new Error(
                "BB_CANCELLATION_LINK_LOST"
              );
            }

            /*
             * Outra requisição pode ter concluído
             * o pagamento enquanto consultávamos o BB.
             */
            if (
              current.status === "PAGA" ||
              current.financialTransaction.status ===
                "PAGO"
            ) {
              throw new Error(
                "BB_CANCELLATION_PAYMENT_STATE_CONFLICT"
              );
            }

            /*
             * Idempotência concorrente.
             */
            if (
              current.status ===
              "CANCELADA"
            ) {
              return {
                billingCharge:
                  current,
                financialTransaction:
                  current.financialTransaction,
                alreadyCancelled:
                  true,
              };
            }

            const nextRevision =
              current.pixRevision + 1;

            const updatedCharge =
              await tx.billingCharge.update({
                where: {
                  id:
                    current.id,
                },

                data: {
                  status:
                    "CANCELADA",

                  pixRevision:
                    nextRevision,

                  rawResponse:
                    safeJson(
                      bankResponse
                    ),

                  errorMessage:
                    null,
                },
              });

            const updatedTransaction =
              await tx.financialTransaction.update({
                where: {
                  id:
                    current.financialTransactionId,
                },

                data: {
                  status:
                    "PENDENTE",

                  paymentProvider:
                    "BANCO_DO_BRASIL",

                  providerTxId:
                    null,

                  providerChargeId:
                    null,

                  chargeStatus:
                    bbStatus,

                  chargeCreatedAt:
                    null,

                  chargeExpiresAt:
                    null,
                },
              });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id ||
                  null,

                userName:
                  req.user?.name ||
                  null,

                userEmail:
                  req.user?.email ||
                  null,

                userRole:
                  req.user?.role ||
                  null,

                action:
                  "CANCEL_BB_FINANCIAL_CHARGE",

                entity:
                  "BillingCharge",

                entityId:
                  String(
                    updatedCharge.id
                  ),

                description:
                  `Cobrança Pix BB do lançamento financeiro ${updatedTransaction.id} cancelada administrativamente.`,

                ipAddress:
                  req.ip,

                metadata:
                  JSON.stringify({
                    billingChargeId:
                      updatedCharge.id,

                    financialTransactionId:
                      updatedTransaction.id,

                    cancelledTxid:
                      current.txid,

                    previousPixRevision:
                      current.pixRevision,

                    nextPixRevision:
                      nextRevision,

                    bbStatus,

                    reason,
                  }),
              },
            });

            return {
              billingCharge:
                updatedCharge,
              financialTransaction:
                updatedTransaction,
              alreadyCancelled:
                false,
            };
          }
        );

      return res.json({
        cancelled: true,

        alreadyCancelled:
          result.alreadyCancelled,

        bbStatus,

        billingCharge:
          result.billingCharge,

        financialTransaction:
          result.financialTransaction,
      });
    } catch (error: any) {
      if (
        error?.message ===
        "BB_CANCELLATION_LINK_LOST"
      ) {
        return res.status(409).json({
          code:
            "BB_CANCELLATION_LINK_LOST",
          message:
            "O vínculo entre a cobrança e o lançamento financeiro não está mais disponível.",
        });
      }

      if (
        error?.message ===
        "BB_CANCELLATION_PAYMENT_STATE_CONFLICT"
      ) {
        return res.status(409).json({
          code:
            "BB_CANCELLATION_PAYMENT_STATE_CONFLICT",
          message:
            "O lançamento foi identificado como pago durante o cancelamento. Nenhuma baixa local de cancelamento foi realizada.",
        });
      }

      console.error(
        "Erro ao cancelar cobrança BB do Financeiro V2:",
        {
          message:
            error?.message,
          status:
            error?.response?.status,
          data:
            error?.response?.data,
        }
      );

      return res.status(500).json({
        code:
          "BB_FINANCIAL_CHARGE_CANCELLATION_FAILED",
        message:
          error?.message ||
          "Não foi possível cancelar a cobrança do Banco do Brasil.",
      });
    }
  }
);

/*
 * Conciliação de uma cobrança BB do Financeiro V2.
 * Usada pelo botão "Conciliar BB" e pelo agendador automático.
 */
const reconcileBbBillingChargeHandler = async (req: AuthRequest, res: any) => {
    try {
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          code: "INVALID_BILLING_CHARGE_ID",
          message: "ID da cobrança inválido.",
        });
      }

      const charge = await prisma.billingCharge.findUnique({
        where: { id },
        include: {
          financialTransaction: true,
        },
      });

      if (!charge) {
        return res.status(404).json({
          code: "BILLING_CHARGE_NOT_FOUND",
          message: "Cobrança não encontrada.",
        });
      }

      /*
       * Este endpoint pertence exclusivamente ao Financeiro V2.
       *
       * O fluxo Payment originado no Protocolo/Contrato continua
       * utilizando /payments/:id/bb-pix-status e não passa por aqui.
       */
      if (charge.provider !== "BANCO_DO_BRASIL") {
        return res.status(409).json({
          code: "BB_RECONCILIATION_PROVIDER_REQUIRED",
          message:
            "Esta cobrança não pertence ao fluxo de cobrança do Banco do Brasil.",
        });
      }

      if (!charge.financialTransactionId || !charge.financialTransaction) {
        return res.status(409).json({
          code: "FINANCIAL_TRANSACTION_LINK_REQUIRED",
          message:
            "Esta cobrança não está vinculada a um lançamento do Financeiro V2.",
        });
      }

      if (!charge.txid) {
        return res.status(409).json({
          code: "BB_TXID_REQUIRED",
          message:
            "Esta cobrança ainda não possui TXID do Banco do Brasil.",
        });
      }

      /*
       * Idempotência:
       * se os dois lados já estiverem consolidados, uma nova consulta
       * não gera segunda baixa, segunda receita ou novo lançamento.
       */
      if (
        charge.status === "PAGA" &&
        charge.financialTransaction.status === "PAGO"
      ) {
        return res.json({
          reconciled: true,
          alreadyReconciled: true,
          bbStatus: "CONCLUIDA",
          billingCharge: charge,
          financialTransaction: charge.financialTransaction,
        });
      }

      if (
        charge.status === "CANCELADA" ||
        charge.financialTransaction.status === "CANCELADO"
      ) {
        return res.status(409).json({
          code: "CANCELLED_OBLIGATION_CANNOT_BE_RECONCILED",
          message:
            "Cobranças ou lançamentos cancelados não podem ser conciliados.",
        });
      }

      if (
        !["EMITIDA", "ENVIADA", "VENCIDA"].includes(charge.status)
      ) {
        return res.status(409).json({
          code: "BILLING_CHARGE_NOT_RECONCILABLE",
          message:
            `A cobrança está com status ${charge.status} e não pode ser conciliada neste momento.`,
        });
      }

      if (charge.financialTransaction.status !== "PENDENTE") {
        return res.status(409).json({
          code: "FINANCIAL_TRANSACTION_STATUS_CONFLICT",
          message:
            `O lançamento financeiro está com status ${charge.financialTransaction.status}.`,
        });
      }

      if (
        charge.amountCents == null ||
        !Number.isInteger(charge.amountCents) ||
        charge.amountCents <= 0
      ) {
        return res.status(409).json({
          code: "CANONICAL_CHARGE_AMOUNT_REQUIRED",
          message:
            "A cobrança não possui valor canônico válido em centavos.",
        });
      }

      if (
        charge.financialTransaction.amountCents == null ||
        charge.financialTransaction.amountCents !== charge.amountCents
      ) {
        return res.status(409).json({
          code: "FINANCIAL_CHARGE_AMOUNT_MISMATCH",
          message:
            "O valor da cobrança não corresponde ao valor canônico do lançamento financeiro.",
        });
      }

      /*
       * Única fonte autorizada para confirmar uma cobrança BB:
       * consulta do próprio TXID junto ao Banco do Brasil.
       */
      const bbResult =
        await getBbPixDueCharge(
          charge.txid
        );

      const bbStatus =
        String(
          bbResult?.status ||
          ""
        ).toUpperCase();

      /*
       * ATIVA, REMOVIDA_PELO_USUARIO_RECEBEDOR etc.:
       * nenhuma baixa financeira é realizada.
       */
      if (bbStatus !== "CONCLUIDA") {
        return res.json({
          reconciled: false,
          alreadyReconciled: false,
          bbStatus,
          message:
            bbStatus
              ? `O Banco do Brasil retornou a cobrança como ${bbStatus}. Nenhum pagamento foi baixado.`
              : "O Banco do Brasil ainda não confirmou o pagamento. Nenhum pagamento foi baixado.",
        });
      }

      /*
       * O padrão Pix CobV pode devolver o recebimento em pix[0].
       * Quando horario estiver disponível, preservamos o instante
       * informado pelo banco. Caso contrário, usamos o instante da
       * confirmação desta consulta.
       */
      const firstPix =
        Array.isArray(bbResult?.pix) &&
        bbResult.pix.length > 0
          ? bbResult.pix[0]
          : null;

      const bankPaidAt =
        firstPix?.horario
          ? new Date(firstPix.horario)
          : null;

      const paidAt =
        bankPaidAt &&
        !Number.isNaN(bankPaidAt.getTime())
          ? bankPaidAt
          : new Date();

      /*
       * Quando o BB informar o valor efetivamente recebido no Pix,
       * validamos contra a obrigação canônica antes de realizar a baixa.
       *
       * O campo valor do Pix é retornado em reais.
       */
      const bankPaidAmountRaw =
        firstPix?.valor != null
          ? String(firstPix.valor)
              .trim()
              .replace(",", ".")
          : null;

      const bankPaidAmountNumber =
        bankPaidAmountRaw
          ? Number(bankPaidAmountRaw)
          : null;

      const bankPaidAmountCents =
        bankPaidAmountNumber != null &&
        Number.isFinite(bankPaidAmountNumber)
          ? Math.round(
              bankPaidAmountNumber * 100
            )
          : null;

      if (
        bankPaidAmountCents != null &&
        bankPaidAmountCents !==
          charge.amountCents
      ) {
        return res.status(409).json({
          code: "BB_PAID_AMOUNT_MISMATCH",
          message:
            "O valor confirmado pelo Banco do Brasil não corresponde ao valor da obrigação financeira. Nenhuma baixa foi realizada.",
        });
      }

      const paidAmountCents =
        bankPaidAmountCents ??
        charge.amountCents;

      const paidAmount =
        legacyReaisFromCents(
          paidAmountCents,
          "integer-reais"
        );

      const reconciled =
        await prisma.$transaction(
          async (tx) => {
            /*
             * Releitura dentro da transação.
             * Evita dupla consolidação em chamadas concorrentes.
             */
            const currentCharge =
              await tx.billingCharge.findUnique({
                where: {
                  id: charge.id,
                },
                include: {
                  financialTransaction: true,
                },
              });

            if (
              !currentCharge ||
              !currentCharge.financialTransactionId ||
              !currentCharge.financialTransaction
            ) {
              throw new Error(
                "FINANCIAL_RECONCILIATION_LINK_LOST"
              );
            }

            if (
              currentCharge.status === "PAGA" &&
              currentCharge.financialTransaction.status === "PAGO"
            ) {
              return {
                billingCharge:
                  currentCharge,
                financialTransaction:
                  currentCharge.financialTransaction,
                alreadyReconciled: true,
              };
            }

            if (
              currentCharge.status === "PAGA" ||
              currentCharge.financialTransaction.status === "PAGO"
            ) {
              throw new Error(
                "FINANCIAL_RECONCILIATION_STATE_CONFLICT"
              );
            }

            const updatedCharge =
              await tx.billingCharge.update({
                where: {
                  id: currentCharge.id,
                },
                data: {
                  status: "PAGA",
                  paidAt,
                  paidAmount,
                  paidAmountCents,
                  rawResponse:
                    safeJson(
                      bbResult
                    ),
                  errorMessage:
                    null,
                },
              });

            const updatedTransaction =
              await tx.financialTransaction.update({
                where: {
                  id:
                    currentCharge.financialTransactionId,
                },
                data: {
                  status: "PAGO",
                  paidAt,
                  paymentConfirmedAt:
                    paidAt,
                  chargeStatus:
                    "CONCLUIDA",
                },
              });

            await tx.auditLog.create({
              data: {
                userId:
                  req.user?.id ||
                  null,

                userName:
                  req.user?.name ||
                  null,

                userEmail:
                  req.user?.email ||
                  null,

                userRole:
                  req.user?.role ||
                  null,

                action:
                  "RECONCILE_BB_FINANCIAL_PAYMENT",

                entity:
                  "FinancialTransaction",

                entityId:
                  String(
                    updatedTransaction.id
                  ),

                description:
                  `Pagamento do lançamento financeiro ${updatedTransaction.id} confirmado pela conciliação com o Banco do Brasil.`,

                ipAddress:
                  req.ip,

                metadata:
                  JSON.stringify({
                    billingChargeId:
                      updatedCharge.id,

                    financialTransactionId:
                      updatedTransaction.id,

                    transactionType:
                      updatedTransaction.type,

                    bbStatus,

                    amountCents:
                      paidAmountCents,

                    paidAt:
                      paidAt.toISOString(),

                    bankPaymentTimestampUsed:
                      Boolean(
                        bankPaidAt &&
                        !Number.isNaN(
                          bankPaidAt.getTime()
                        )
                      ),
                  }),
              },
            });

            return {
              billingCharge:
                updatedCharge,

              financialTransaction:
                updatedTransaction,

              alreadyReconciled:
                false,
            };
          }
        );

      const confirmationEmail =
          reconciled.alreadyReconciled
            ? {
                status: "SKIPPED",
                reason:
                  "Pagamento já estava conciliado anteriormente.",
              }
            : await sendFinancePaymentConfirmationEmail(
                reconciled.financialTransaction.id,
                "BANCO_DO_BRASIL"
              );

        return res.json({
        reconciled: true,
        alreadyReconciled:
          reconciled.alreadyReconciled,
        bbStatus,
        billingCharge:
          reconciled.billingCharge,
        financialTransaction:
          reconciled.financialTransaction,
        confirmationEmail,
        });
    } catch (error: any) {
      if (
        error?.message ===
        "FINANCIAL_RECONCILIATION_STATE_CONFLICT"
      ) {
        return res.status(409).json({
          code: "FINANCIAL_RECONCILIATION_STATE_CONFLICT",
          message:
            "A cobrança e o lançamento financeiro apresentam estados divergentes. Nenhuma baixa foi realizada.",
        });
      }

      if (
        error?.message ===
        "FINANCIAL_RECONCILIATION_LINK_LOST"
      ) {
        return res.status(409).json({
          code: "FINANCIAL_RECONCILIATION_LINK_LOST",
          message:
            "O vínculo entre a cobrança e o lançamento financeiro não está disponível.",
        });
      }

      console.error(
        "Erro ao conciliar cobrança BB do Financeiro V2:",
        {
          message:
            error?.message,
          status:
            error?.response?.status,
          data:
            error?.response?.data,
        }
      );

      return res.status(502).json({
        code: "BB_FINANCIAL_RECONCILIATION_FAILED",
        message:
          error?.response?.data?.detail ||
          error?.response?.data?.message ||
          error?.message ||
          "Não foi possível consultar ou conciliar a cobrança no Banco do Brasil.",
      });
    }
};

app.post(
  "/billing-charges/:id/reconcile-bb",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  reconcileBbBillingChargeHandler
);

/*
 * Baixa automática: consulta no BB as cobranças em aberto
 * e concilia as que já foram pagas. Roda no agendador
 * financeiro, no máximo a cada BB_RECONCILE_INTERVAL_MINUTES.
 */
let lastFinanceBbReconcileAt = 0;

async function processFinanceBbReconciliation(options: { force?: boolean } = {}) {
  const intervalMinutes = Math.max(
    5,
    Number(process.env.BB_RECONCILE_INTERVAL_MINUTES || 10) || 10
  );
  const nowMs = Date.now();

  if (!options.force && nowMs - lastFinanceBbReconcileAt < intervalMinutes * 60 * 1000) {
    return { executed: false, reason: `Intervalo de ${intervalMinutes} min ainda não passou.` };
  }

  lastFinanceBbReconcileAt = nowMs;

  const openCharges = await prisma.billingCharge.findMany({
    where: {
      provider: "BANCO_DO_BRASIL",
      status: { in: ["EMITIDA", "ENVIADA", "VENCIDA"] },
      txid: { not: null },
      financialTransactionId: { not: null },
      financialTransaction: { status: "PENDENTE" },
    },
    select: { id: true },
    orderBy: { id: "asc" },
    take: 200,
  });

  const summary = {
    executed: true,
    checked: 0,
    paid: 0,
    pending: 0,
    errors: 0,
    paidChargeIds: [] as number[],
    errorDetails: [] as { id: number; message: string }[],
  };

  for (const { id } of openCharges) {
    const fake: any = {
      statusCode: 200,
      body: null,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: any) { this.body = payload; return this; },
    };

    await reconcileBbBillingChargeHandler(
      {
        params: { id: String(id) },
        user: { id: null, name: "CRON", email: null, role: "SYSTEM" },
        ip: "127.0.0.1",
      } as any,
      fake
    );

    summary.checked += 1;

    if (fake.statusCode >= 400) {
      summary.errors += 1;
      summary.errorDetails.push({ id, message: String(fake.body?.message || fake.statusCode) });
    } else if (fake.body?.reconciled && !fake.body?.alreadyReconciled) {
      summary.paid += 1;
      summary.paidChargeIds.push(id);
    } else {
      summary.pending += 1;
    }
  }

  return summary;
}

app.post(
  "/billing-charges/:id/mark-paid",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID da cobrança inválido.",
        });
      }

      const charge = await prisma.billingCharge.findUnique({
        where: { id },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: {
            include: {
              proposal: true,
            },
          },
          fiscalDocuments: true,
        },
      });

      if (!charge) {
        return res.status(404).json({
          message: "Cobrança não encontrada.",
        });
      }

      if (charge.status === "PAGA") {
        return res.status(400).json({
          message: "Esta cobrança já está marcada como paga.",
        });
      }

      /*
       * Cobranças do Banco do Brasil podem receber baixa por dois caminhos:
       *
       * 1. Conciliação bancária pelo TXID, quando o próprio BB confirma
       *    o pagamento;
       *
       * 2. Baixa administrativa manual, quando um GERENTE ou PROGRAMADOR
       *    possui confirmação externa do recebimento.
       *
       * Para cobrança BB, a baixa manual exige justificativa expressa
       * para preservar a rastreabilidade e a auditoria.
       */
      const manualReason =
        typeof req.body?.manualReason === "string"
          ? req.body.manualReason.trim()
          : "";

      if (
        charge.provider === "BANCO_DO_BRASIL" &&
        !manualReason
      ) {
        return res.status(400).json({
          code: "BB_MANUAL_PAYMENT_REASON_REQUIRED",
          message:
            "Informe o motivo da baixa manual desta cobrança do Banco do Brasil.",
        });
      }

      if (charge.status !== "ENVIADA" && charge.status !== "EMITIDA") {
        return res.status(400).json({
          message:
            "Somente cobranças emitidas ou enviadas podem ser marcadas como pagas.",
        });
      }

      const paidAt = normalizeNullableDate(req.body?.paidAt) || new Date();

      let paidAmountCents: number;

      try {
        paidAmountCents = resolvePaidAmountCents({
          obligationAmountCents: charge.amountCents,
          paidAmountCents: req.body?.paidAmountCents,
          paidAmountReais: req.body?.paidAmount,
        });
      } catch (moneyError) {
        const status = moneyError instanceof AmbiguousMoneyError ? 409 : 400;
        return res.status(status).json({
          code: moneyError instanceof AmbiguousMoneyError
            ? moneyError.code
            : "INVALID_MONEY_VALUE",
          message: moneyError instanceof Error
            ? moneyError.message
            : "O valor pago é inválido.",
        });
      }

      // Espelho persistido legado e valor decimal restrito às saídas humanas.
      const paidAmount = legacyReaisFromCents(
        paidAmountCents,
        "integer-reais"
      );
      const paidAmountReais = legacyReaisFromCents(
        paidAmountCents,
        "decimal-reais"
      );

        /*
         * Financeiro V2: baixa manual atômica.
         *
         * Cobranças já vinculadas a FinancialTransaction e sem
         * protocolo/contrato pertencem ao Financeiro V2.
         */
        if (
          charge.financialTransactionId &&
          !charge.protocolId &&
          !charge.contractId
        ) {
          let manualBankChargeStatus:
            string | null =
            null;

          /*
           * Se a cobrança pertence ao Banco do Brasil,
           * a CobV deve deixar de estar pagável ANTES
           * da baixa administrativa local.
           */
          if (
            charge.provider ===
            "BANCO_DO_BRASIL"
          ) {
            if (!charge.txid) {
              return res.status(409).json({
                code:
                  "BB_TXID_REQUIRED_FOR_MANUAL_PAYMENT",
                message:
                  "A cobrança do Banco do Brasil não possui TXID. A baixa manual foi bloqueada.",
              });
            }

            let currentBbCharge: any;

            try {
              currentBbCharge =
                await getBbPixDueCharge(
                  charge.txid
                );
            } catch (error: any) {
              console.error(
                "Erro ao consultar CobV BB antes da baixa manual:",
                {
                  billingChargeId:
                    charge.id,
                  txid:
                    charge.txid,
                  status:
                    error?.response?.status,
                  data:
                    error?.response?.data,
                }
              );

              return res.status(502).json({
                code:
                  "BB_MANUAL_PAYMENT_PRECHECK_FAILED",
                message:
                  "Não foi possível consultar a cobrança no Banco do Brasil. A baixa manual não foi realizada.",
              });
            }

            const currentBbStatus =
              String(
                currentBbCharge?.status ||
                ""
              ).toUpperCase();

            if (
              currentBbStatus ===
              "CONCLUIDA"
            ) {
              return res.status(409).json({
                code:
                  "BB_CHARGE_ALREADY_PAID",
                bbStatus:
                  currentBbStatus,
                message:
                  "O Banco do Brasil já informa esta cobrança como CONCLUIDA. Utilize a conciliação do BB para confirmar o pagamento.",
              });
            }

            if (
              currentBbStatus ===
              "REMOVIDA_PELO_USUARIO_RECEBEDOR"
            ) {
              manualBankChargeStatus =
                currentBbStatus;
            } else if (
              currentBbStatus ===
              "ATIVA"
            ) {
              let removedBbCharge: any;

              try {
                removedBbCharge =
                  await removeBbPixDueCharge(
                    charge.txid
                  );
              } catch (error: any) {
                console.error(
                  "Erro ao remover CobV BB antes da baixa manual:",
                  {
                    billingChargeId:
                      charge.id,
                    txid:
                      charge.txid,
                    status:
                      error?.response?.status,
                    data:
                      error?.response?.data,
                  }
                );

                return res.status(502).json({
                  code:
                    "BB_CHARGE_REMOVAL_FAILED",
                  message:
                    "O Banco do Brasil não confirmou a remoção da cobrança. A baixa manual não foi realizada para evitar pagamento duplicado.",
                });
              }

              const removedBbStatus =
                String(
                  removedBbCharge?.status ||
                  ""
                ).toUpperCase();

              if (
                removedBbStatus !==
                "REMOVIDA_PELO_USUARIO_RECEBEDOR"
              ) {
                return res.status(409).json({
                  code:
                    "BB_CHARGE_REMOVAL_NOT_CONFIRMED",
                  bbStatus:
                    removedBbStatus ||
                    null,
                  message:
                    "A cobrança não foi confirmada como removida pelo Banco do Brasil. A baixa manual foi bloqueada.",
                });
              }

              manualBankChargeStatus =
                removedBbStatus;
            } else {
              return res.status(409).json({
                code:
                  "BB_CHARGE_STATUS_BLOCKS_MANUAL_PAYMENT",
                bbStatus:
                  currentBbStatus ||
                  null,
                message:
                  currentBbStatus
                    ? `A cobrança está com status ${currentBbStatus} no Banco do Brasil. A baixa manual foi bloqueada.`
                    : "O Banco do Brasil não retornou um status válido para a cobrança. A baixa manual foi bloqueada.",
              });
            }
          }

          const consolidated =
            await prisma.$transaction(
              async (tx) => {
                const currentTransaction =
                  await tx.financialTransaction.findUnique({
                    where: {
                      id:
                        charge.financialTransactionId!,
                    },
                  });

                if (!currentTransaction) {
                  throw new Error(
                    "FINANCIAL_TRANSACTION_LINK_REQUIRED"
                  );
                }

                const updatedCharge =
                  await tx.billingCharge.update({
                    where: {
                      id:
                        charge.id,
                    },
                    data: {
                      status:
                        "PAGA",
                      paidAt,
                      paidAmount,
                      paidAmountCents,
                      rawWebhook:
                        req.body?.rawWebhook
                          ? JSON.stringify(
                              req.body.rawWebhook
                            )
                          : charge.rawWebhook,
                    },
                  });

                const updatedTransaction =
                  await tx.financialTransaction.update({
                    where: {
                      id:
                        currentTransaction.id,
                    },
                    data: {
                      status:
                        "PAGO",
                      paidAt,
                      paymentConfirmedAt:
                        paidAt,
                      ...(
                        manualBankChargeStatus
                          ? {
                              chargeStatus:
                                manualBankChargeStatus,
                            }
                          : {}
                      ),
                    },
                  });

                await tx.auditLog.create({
                  data: {
                    userId:
                      req.user?.id ||
                      null,
                    userName:
                      req.user?.name ||
                      null,
                    userEmail:
                      req.user?.email ||
                      null,
                    userRole:
                      req.user?.role ||
                      null,
                    action:
                      "MARK_BILLING_CHARGE_PAID",
                    entity:
                      "BillingCharge",
                    entityId:
                      String(charge.id),
                    description:
                      charge.provider ===
                      "BANCO_DO_BRASIL"
                        ? `Cobrança #${charge.id} do Banco do Brasil marcada como paga manualmente.`
                        : `Cobrança #${charge.id} marcada como paga.`,
                    ipAddress:
                      req.ip,
                    metadata:
                      JSON.stringify({
                        confirmationSource:
                          "MANUAL",
                        billingChargeId:
                          charge.id,
                        financialTransactionId:
                          updatedTransaction.id,
                        provider:
                          charge.provider,
                        txid:
                          charge.txid ||
                          null,
                        manualReason:
                          charge.provider ===
                          "BANCO_DO_BRASIL"
                            ? manualReason
                            : null,
                        bankChargeStatusAfterManualRemoval:
                          manualBankChargeStatus,
                        paidAt:
                          paidAt.toISOString(),
                        paidAmountCents,
                      }),
                  },
                });

                return {
                  billingCharge:
                    updatedCharge,
                  financialTransaction:
                    updatedTransaction,
                };
              }
            );

          const confirmationEmail =
            await sendFinancePaymentConfirmationEmail(
              consolidated.financialTransaction.id,
              "MANUAL"
            );

          return res.json({
            ...consolidated.billingCharge,
            financialTransaction:
              consolidated.financialTransaction,
            confirmationEmail,
          });
        }

      const paidCharge = await prisma.billingCharge.update({
        where: { id: charge.id },
        data: {
          status: "PAGA",
          paidAt,
          paidAmount,
          paidAmountCents,
          rawWebhook: req.body?.rawWebhook
            ? JSON.stringify(req.body.rawWebhook)
            : charge.rawWebhook,
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: {
            include: {
              proposal: true,
            },
          },
          fiscalDocuments: true,
        },
      });

      const competenceMonth = getCompetenceMonthFromDate(paidAt);

      const contractsCategory =
        await prisma.financialCategory.upsert({
          where: {
            name_type: {
              name: "Contratos",
              type: "RECEITA",
            },
          },
          update: {
            active: true,
          },
          create: {
            name: "Contratos",
            type: "RECEITA",
            active: true,
            color: "#0f766e",
          },
        });

      /*
       * ======================================================
       * COBRANÇA -> FINANCEIRO
       * ======================================================
       *
       * BillingCharge é a origem operacional da receita.
       * O lançamento financeiro derivado dela precisa ficar
       * vinculado 1:1 por financialTransactionId.
       *
       * Não usamos descrição como vínculo permanente.
       */
      let linkedFinancialTransaction =
        charge.financialTransactionId
          ? await prisma.financialTransaction.findUnique({
              where: {
                id: charge.financialTransactionId,
              },
            })
          : null;

      /*
       * Compatibilidade apenas para registros antigos criados
       * antes da implantação do vínculo 1:1.
       */
      if (!linkedFinancialTransaction) {
        linkedFinancialTransaction =
          await prisma.financialTransaction.findFirst({
            where: {
              type: "ENTRADA",
              source: "CONTRATO",
              protocolId: charge.protocolId,
              amount: paidAmount,
              amountCents: paidAmountCents,
              dueDate: charge.dueDate,
              description: {
                contains: `Cobrança #${charge.id}`,
              },
              billingCharge: null,
            },
            orderBy: {
              id: "asc",
            },
          });
      }

      /*
       * Lançamento já feito pela tela de Lançamentos (secretária)
       * para esta mesma etapa da proposta: vincula em vez de duplicar.
       */
      if (
        !linkedFinancialTransaction &&
        charge.contract?.proposalId &&
        (charge.chargeType === "ENTRADA" ||
          charge.chargeType === "PARCELA")
      ) {
        const proposalEntry =
          await prisma.financialTransaction.findFirst({
            where: {
              proposalId: charge.contract.proposalId,
              type: charge.chargeType,
              installmentNumber:
                charge.chargeType === "ENTRADA"
                  ? 0
                  : charge.installmentNumber ?? -1,
              status: {
                not: "CANCELADO",
              },
              billingCharge: null,
            },
            orderBy: {
              id: "asc",
            },
          });

        if (proposalEntry) {
          linkedFinancialTransaction =
            await prisma.financialTransaction.update({
              where: {
                id: proposalEntry.id,
              },
              data: {
                status: "PAGO",
                paidAt,
                paymentConfirmedAt: paidAt,
              },
            });
        }
      }

      if (!linkedFinancialTransaction) {
        linkedFinancialTransaction =
          await prisma.financialTransaction.create({
            data: {
              type: "ENTRADA",
              source: "CONTRATO",
              categoryId: contractsCategory.id,
              status: "PAGO",

              protocolId: charge.protocolId,
              clientId: charge.clientId,

              catalogServiceId:
                charge.protocol?.serviceType?.id || null,

              description: `Entrada paga - Cobrança #${charge.id} - ${
                charge.contract?.contractNumber ||
                charge.protocol.protocolNumber
              }`,

              amount: paidAmount,
              amountCents: paidAmountCents,
              dueDate: charge.dueDate,
              paidAt,
              competenceMonth,

              clientName: charge.client.name,

              notes:
                req.body?.notes ||
                `Pagamento confirmado da cobrança de entrada vinculada ao protocolo ${charge.protocol.protocolNumber}.`,

              createdById:
                req.user?.id || null,
            },
          });
      }

      if (
        charge.financialTransactionId !==
        linkedFinancialTransaction.id
      ) {
        await prisma.billingCharge.update({
          where: {
            id: charge.id,
          },
          data: {
            financialTransactionId:
              linkedFinancialTransaction.id,
          },
        });
      }

      // ------------------------------------------------------
      // COMISSÃO DO PARCEIRO
      // Libera somente após pagamento da ENTRADA.
      // Parcelas posteriores não alteram a comissão.
      // ------------------------------------------------------

      if (charge.chargeType === "ENTRADA") {
        await releasePartnerCommissionForEntryPayment(
          prisma,
          {
            protocolId: charge.protocolId,
            contractId: charge.contractId,
            paidAt,
          }
        );
      }

      const nextDeadline =
        charge.contract?.deadlineDate ||
        (charge.contract?.proposal?.executionDays
          ? addDays(paidAt, Number(charge.contract.proposal.executionDays))
          : charge.protocol.deadlineDate);

      await prisma.protocol.update({
        where: {
          id: charge.protocolId,
        },
        data: {
          status: "EM_EXECUCAO",
          deadlineDate: nextDeadline || undefined,
        },
      });

      let generatedReceipt: any = null;
      let receiptEmailSent = false;

      if (charge.fiscalMode === "RECIBO_POSTERIOR") {
        const existingReceipt = charge.fiscalDocuments.find(
          (document) =>
            document.status === "ANEXADO" &&
            document.type === "RECIBO" &&
            document.moment === "POS_PAGAMENTO"
        );

        if (!existingReceipt) {
          const receiptPdf = await generateReceiptPdfForBillingCharge({
            ...paidCharge,
            paidAt,
            paidAmount: paidAmountReais,
          });

          generatedReceipt = await prisma.fiscalDocument.create({
            data: {
              protocolId: charge.protocolId,
              clientId: charge.clientId,
              contractId: charge.contractId,
              billingChargeId: charge.id,
              createdById: req.user?.id || null,

              type: "RECIBO",
              moment: "POS_PAGAMENTO",
              status: "ANEXADO",

              number: `REC-${String(charge.id).padStart(6, "0")}`,
              issuedAt: paidAt,
              amount: paidAmount,
              amountCents: paidAmountCents,

              fileName: receiptPdf.fileName,
              filePath: receiptPdf.publicPath,
              mimeType: "application/pdf",
              size: fs.existsSync(receiptPdf.filePath)
                ? fs.statSync(receiptPdf.filePath).size
                : null,

              notes:
                `Recibo gerado automaticamente após confirmação do pagamento da ${getBillingChargeStageLabel(charge)}.`,
            },
          });

          await createProposalHistory({
            protocolId: charge.protocolId,
            proposalId: charge.contract?.proposalId || null,
            eventType: "RECIBO_GERADO_AUTOMATICAMENTE",
            title: "Recibo de pagamento gerado automaticamente",
            description:
              `O recibo da ${getBillingChargeStageLabel(charge)} foi gerado automaticamente após a confirmação do pagamento.`,
            recipient: charge.client.email || null,
            senderName: req.user?.name || "Sistema",
            senderEmail: req.user?.email || null,
            createdById: req.user?.id || null,
            metadata: {
              billingChargeId: charge.id,
              fiscalDocumentId: generatedReceipt.id,
              amount: paidAmountReais,
              amountCents: paidAmountCents,
              paidAt,
              filePath: receiptPdf.publicPath,
            },
          });

          if (charge.client.email) {
            try {
              const settings = await getSmtpSettings();
              const company = await getCompanySettings();
              const transporter = await createTransporterFromSettings();

              if (transporter) {
                const publicBaseUrl = getBillingPublicBaseUrl();
                const chargeUrl = `${publicBaseUrl}/cobranca/${charge.id}`;

                const html = `
                  <div style="font-family:Arial,sans-serif;background:#f4f7f5;padding:24px;">
                    <div style="max-width:720px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid #dfe7e2;">
                      <div style="background:#123c32;color:#ffffff;padding:24px;">
                        <h1 style="margin:0;font-size:24px;">Recibo de pagamento</h1>
                        <p style="margin:8px 0 0;color:#d8f3e5;">
                          ${company.companyName || "AMAZONIKA Engenharia & Meio Ambiente"}
                        </p>
                      </div>

                      <div style="padding:24px;color:#1f2937;">
                        <p>Prezado(a) <strong>${charge.client.name}</strong>,</p>

                        <p style="line-height:1.6;">
                          Confirmamos o pagamento da ${getBillingChargeStageLabel(charge)} referente ao protocolo
                          <strong>${charge.protocol.protocolNumber}</strong>.
                          O recibo de pagamento segue em anexo.
                        </p>

                        <div style="background:#f8fbf9;border:1px solid #dfe7e2;border-radius:14px;padding:16px;margin:18px 0;">
                          <p><strong>Contrato:</strong> ${charge.contract?.contractNumber || "-"}</p>
                          <p><strong>Serviço:</strong> ${charge.protocol.serviceType?.name || "-"}</p>
                          <p><strong>Valor pago:</strong> ${formatCurrencyBRFromCents(
                            paidAmountCents,
                            "Valor pago no recibo"
                          )}</p>
                          <p><strong>Data do pagamento:</strong> ${new Intl.DateTimeFormat("pt-BR", {
                            timeZone: "America/Belem",
                            day: "2-digit",
                            month: "2-digit",
                            year: "numeric",
                          }).format(paidAt)}</p>
                        </div>

                        <p style="line-height:1.6;">
                          Com a confirmação do pagamento, a situação financeira do contrato foi
                          atualizada conforme as condições contratuais.
                        </p>

                        <p style="text-align:center;margin:28px 0;">
                          <a href="${chargeUrl}" target="_blank"
                            style="display:inline-block;background:#123c32;color:#ffffff;text-decoration:none;padding:14px 24px;border-radius:999px;font-weight:bold;">
                            Abrir cobrança
                          </a>
                        </p>
                      </div>
                    </div>
                  </div>
                `;

                const info = await transporter.sendMail({
                  from: settings.smtpFrom,
                  to: charge.client.email,
                  subject: `Recibo de pagamento — ${charge.protocol.protocolNumber}`,
                  html,
                  attachments: [
                    ...getEmailImageAttachments(),
                    {
                      filename: receiptPdf.fileName,
                      path: receiptPdf.filePath,
                    },
                  ],
                });

                receiptEmailSent = true;

                await createProposalHistory({
                  protocolId: charge.protocolId,
                  proposalId: charge.contract?.proposalId || null,
                  eventType: "RECIBO_ENVIADO_AO_CLIENTE",
                  title: "Recibo de pagamento enviado ao cliente",
                  description: `O recibo da ${getBillingChargeStageLabel(charge)} foi enviado por e-mail para ${charge.client.email}.`,
                  recipient: charge.client.email,
                  senderName: req.user?.name || "Sistema",
                  senderEmail: req.user?.email || null,
                  createdById: req.user?.id || null,
                  metadata: {
                    billingChargeId: charge.id,
                    fiscalDocumentId: generatedReceipt.id,
                    messageId: info.messageId,
                    accepted: info.accepted,
                    rejected: info.rejected,
                  },
                });
              }
            } catch (emailError) {
              console.error("Pagamento confirmado, mas erro ao enviar recibo:", emailError);

              await createProposalHistory({
                protocolId: charge.protocolId,
                proposalId: charge.contract?.proposalId || null,
                eventType: "ERRO_ENVIO_RECIBO",
                title: "Recibo gerado, mas não enviado por e-mail",
                description:
                  "O recibo foi gerado automaticamente, mas ocorreu erro no envio por e-mail.",
                recipient: charge.client.email || null,
                senderName: req.user?.name || "Sistema",
                senderEmail: req.user?.email || null,
                createdById: req.user?.id || null,
                metadata: {
                  billingChargeId: charge.id,
                  fiscalDocumentId: generatedReceipt?.id || null,
                  error:
                    emailError instanceof Error
                      ? emailError.message
                      : String(emailError),
                },
              });
            }
          }
        }
      }

      await createProposalHistory({
        protocolId: charge.protocolId,
        proposalId: charge.contract?.proposalId || null,
        eventType: "PAGAMENTO_CONFIRMADO",
        title: `Pagamento da ${getBillingChargeStageLabel(charge)} confirmado`,
        description:
          `O pagamento da ${getBillingChargeStageLabel(charge)} foi confirmado. O protocolo foi atualizado conforme as condições contratuais.`,
        recipient: charge.client.email || null,
        senderName: req.user?.name || "Sistema",
        senderEmail: req.user?.email || null,
        createdById: req.user?.id || null,
        metadata: {
          billingChargeId: charge.id,
          amount: paidAmountReais,
          amountCents: paidAmountCents,
          paidAt,
          protocolStatus:
            charge.chargeType === "ENTRADA"
              ? "EM_EXECUCAO"
              : charge.protocol.status,
          deadlineDate: nextDeadline,
          receiptGenerated: Boolean(generatedReceipt),
          receiptEmailSent,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "MARK_BILLING_CHARGE_PAID",
          entity: "BillingCharge",
          entityId: String(charge.id),
          description:
            charge.provider === "BANCO_DO_BRASIL"
              ? `Cobrança #${charge.id} do Banco do Brasil marcada como paga manualmente.`
              : `Cobrança #${charge.id} marcada como paga.`,
          ipAddress: req.ip,
          metadata: JSON.stringify({
            confirmationSource:
              charge.provider === "BANCO_DO_BRASIL"
                ? "MANUAL"
                : "ADMINISTRATIVE",
            provider: charge.provider,
            txid: charge.txid || null,
            manualReason:
              charge.provider === "BANCO_DO_BRASIL"
                ? manualReason
                : null,
            paidAt: paidAt.toISOString(),
            paidAmountCents,
          }),
        },
      });

      const finalCharge = await prisma.billingCharge.findUnique({
        where: {
          id: charge.id,
        },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: {
            include: {
              proposal: true,
            },
          },
          fiscalDocuments: {
            orderBy: {
              createdAt: "desc",
            },
          },
        },
      });

      return res.json({
        ...finalCharge,
        receiptGenerated: Boolean(generatedReceipt),
        receiptEmailSent,
      });
    } catch (error) {
      console.error("Erro ao marcar cobrança como paga:", error);

      return res.status(500).json({
        message:
          error instanceof Error
            ? error.message
            : "Erro ao marcar cobrança como paga.",
      });
    }
  }
);

app.post(
  "/payments/:id/issue-bb-pix",
  authMiddleware,
  requireRoles(["GERENTE", "PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const id = Number(req.params.id);

      if (!id) {
        return res.status(400).json({
          message: "ID da cobrança inválido.",
        });
      }

      const payment = await prisma.payment.findUnique({
        where: { id },
        include: {
          client: true,
          protocol: {
            include: {
              serviceType: true,
            },
          },
          contract: true,
        },
      });

      if (!payment) {
        return res.status(404).json({
          message: "Cobrança não encontrada.",
        });
      }

      if (payment.status === "PAGO") {
        return res.status(400).json({
          message: "Esta cobrança já está marcada como paga.",
        });
      }

      if (!payment.contract) {
        return res.status(400).json({
          message: "A cobrança precisa estar vinculada a um contrato.",
        });
      }

      if (payment.contract.status !== "ASSINADO") {
        return res.status(400).json({
          message:
            "A cobrança só pode ser emitida após assinatura do contrato.",
        });
      }

      if (payment.pixCopiaECola && payment.txid) {
        return res.json(payment);
      }

      const amountInCents = paymentAmountToCents(payment);

      if (amountInCents <= 0) {
        return res.status(400).json({
          message: "O valor da cobrança deve ser maior que zero.",
        });
      }

      const txid = `AMZ${String(payment.id).padStart(10, "0")}`;

      const bbResponse = await createBbPixCharge({
        txid,
        amountInCents,
        debtorName: payment.client.name,
        debtorCpfCnpj: payment.client.cpfCnpj,
        description: `Entrada ${payment.protocol.protocolNumber}`,
      });

      const pixCopiaECola =
        bbResponse?.pixCopiaECola ||
        bbResponse?.brcode ||
        bbResponse?.qrcode ||
        bbResponse?.qrCode ||
        null;

      const pixQrCode =
        bbResponse?.imagemQrcode ||
        bbResponse?.imagemQRCode ||
        bbResponse?.qrCodeImagem ||
        null;

      const updated = await prisma.payment.update({
        where: { id: payment.id },
        data: {
          provider: "BANCO_DO_BRASIL",
          providerEnv: process.env.BB_ENV || "sandbox",
          providerChargeId: bbResponse?.loc?.id
            ? String(bbResponse.loc.id)
            : bbResponse?.location
            ? String(bbResponse.location)
            : null,
          txid,
          pixCopiaECola,
          pixQrCode,
          providerRaw: JSON.stringify(bbResponse),
        },
        include: {
          client: true,
          protocol: true,
          contract: true,
        },
      });

      await createProposalHistory({
        protocolId: payment.protocolId,
        proposalId: payment.contract.proposalId || null,
        eventType: "COBRANCA_BB_PIX_EMITIDA",
        title: "Cobrança Pix BB emitida",
        description:
          "Cobrança Pix emitida pelo Banco do Brasil para pagamento contratual.",
        recipient: payment.client.email || null,
        senderName: req.user?.name || null,
        senderEmail: req.user?.email || null,
        createdById: req.user?.id || null,
        metadata: {
          paymentId: payment.id,
          contractId: payment.contractId,
          contractNumber: payment.contract.contractNumber,
          protocolNumber: payment.protocol.protocolNumber,
          txid,
          provider: "BANCO_DO_BRASIL",
          providerEnv: process.env.BB_ENV || "sandbox",
          amount: payment.amount,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user?.id || null,
          userName: req.user?.name || null,
          userEmail: req.user?.email || null,
          userRole: req.user?.role || null,
          action: "ISSUE_BB_PIX_PAYMENT",
          entity: "Payment",
          entityId: String(payment.id),
          description: `Pix BB emitido para cobrança ${payment.id}.`,
          ipAddress: req.ip,
          metadata: JSON.stringify({
            txid,
            providerEnv: process.env.BB_ENV || "sandbox",
          }),
        },
      });

      return res.json(updated);
    } catch (error) {
      console.error("Erro ao emitir Pix BB:", error);

      return res.status(500).json({
        message:
          error instanceof Error
            ? error.message
            : "Erro ao emitir Pix pelo Banco do Brasil.",
      });
    }
  }
);


// Diagnóstico do Pix BB (sem expor segredos): config, certificado, OAuth e consulta /cob.
app.get(
  "/bb-pix/connection-check",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (_req, res) => {
    try {
      return res.json(await checkBbPixConnection());
    } catch (error: any) {
      return res.status(500).json({ message: error?.message || "Falha no diagnóstico do Pix BB." });
    }
  }
);

//#__________________________________#rota temporaria

app.post(
  "/bb-pix/test-charge",
  authMiddleware,
  requireRoles(["PROGRAMADOR"]),
  async (req: any, res) => {
    try {
      const txid = `AMZ${Date.now()}${crypto.randomBytes(8).toString("hex")}`.slice(
        0,
        35
      );

      const result = await createBbPixCharge({
        txid,
        amountInCents: 100, // R$ 1,00
        debtorName: "Plinio Marcos Bahia Potyguara",
        debtorCpfCnpj: "73268070272",
        description: "Teste de cobrança PIX BB",
      });

      return res.json({
        success: true,
        txid,
        result,
      });
    } catch (error: any) {
      console.error("Erro no teste BB PIX:", {
        message: error?.message,
        status: error?.response?.status,
        data: error?.response?.data,
        headers: error?.response?.headers,
      });

      return res.status(500).json({
        success: false,
        message:
          error?.response?.data?.mensagem ||
          error?.response?.data?.message ||
          error?.message ||
          "Erro no teste BB PIX.",
        bbStatus: error?.response?.status || null,
        bbData: error?.response?.data || null,
      });
    }
  }
);


// ------------------------------------------------------
// MÓDULO DE PARCEIROS
// ------------------------------------------------------

registerPartnerRoutes({
  app,
  prisma,
  authMiddleware,
  requireRoles,
});

registerPartnerReferralRoutes({
  app,
  prisma,
  authMiddleware,
  requireRoles,
});

registerPartnerCommissionRoutes({
  app,
  prisma,
  authMiddleware,
  requireRoles,
});


registerCatalogRoutes({
  app,
  prisma,
  authMiddleware,
  requireRoles,
});

// ------------------------------------------------------
// BIBLIOTECA DE MODELOS CONTRATUAIS
// ------------------------------------------------------

app.use(
  createContractTemplateRouter({
    prisma,
    authMiddleware,
    requireRoles,
  })
);

app.use(
  createClauseLibraryRouter({
    prisma,
    authMiddleware,
    requireRoles,
  })
);

app.use(
  createContractDraftRouter({
    prisma,
    authMiddleware,
    requireRoles,
  })
);

app.use(
  createContractRevisionWorkflowRouter({
    prisma,
    authMiddleware,
    requireRoles,
  })
);


registerStandaloneProposalRoutes({
  app,
  prisma,
  authMiddleware,
  requireRoles,
  upload,
  createTransporterFromSettings,
  getSmtpSettings,
  getEmailImageAttachments,
});

registerFieldScheduleRoutes({
  app,
  prisma,
  authMiddleware,
  requireRoles,
  createTransporterFromSettings,
  getSmtpSettings,
  getEmailImageAttachments,
});

registerDemandRoutes({
  app,
  prisma,
  authMiddleware,
  requireRoles,
});

app.get("/health", (_req, res) => {
  return res.json({
    name: "SIS Amazonika API",
    status: "online",
    port: PORT,
  });
});

app.listen(PORT, () => {
  console.log(`SIS Amazonika API rodando em http://localhost:${PORT}`);
});
