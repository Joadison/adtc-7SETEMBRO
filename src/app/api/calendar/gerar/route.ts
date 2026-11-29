import { NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { parseDescription, type EscalaFields, type FieldKey } from "@/lib/calendar-description";
import { CONJUNTOS_IA, PESSOAS_IA } from "@/lib/escala-people";
import { MESES } from "@/lib/escala-types";
import { DIA, diaDaSemana, type AtribuicoesIA } from "@/lib/escala-utils";
import { apiRoute, getCalendar, HttpError, requireAuth, startOfMonthBR } from "@/lib/google-calendar";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60; // segundos (com tentativas extras a chamada pode demorar mais)

// ---------- entrada ----------

interface Body {
  mes: string;
  ano: number;
  /** estrutura atual do formulário: a IA só devolve atribuições, nunca recria cultos */
  semanas: { id: string; cultos: { id: string; data: string; dataISO?: string; nome: string; pregador?: string }[] }[];
  /** true = devolve só o prompt (para depurar), sem chamar a IA */
  debug?: boolean;
}

const NOMES_DIA = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];

/** Quinta: sem porteiro 2 e sem professoras. Domingo: com professoras (Up = Maiores, Dow = Menores). */
function camposDoDia(dia: number): FieldKey[] {
  if (dia === DIA.QUINTA) return ["porteiro1", "recepcao"];
  if (dia === DIA.DOMINGO) return ["porteiro1", "porteiro2", "recepcao", "professoraUp", "professoraDow"];
  return ["porteiro1", "porteiro2", "recepcao"];
}

const permitidos = (campo: FieldKey): readonly string[] =>
  campo === "recepcao" ? PESSOAS_IA.recepcao
  : campo === "professoraUp" || campo === "professoraDow" ? PESSOAS_IA.professoras
  : PESSOAS_IA.porteiros;

// ---------- histórico (lido do JSON do description) ----------

const FUNCOES: [FieldKey, "porteiro" | "recepcao" | "professora"][] = [
  ["porteiro1", "porteiro"],
  ["porteiro2", "porteiro"],
  ["recepcao", "recepcao"],
  ["professora", "professora"],
  ["professoraUp", "professora"],
  ["professoraDow", "professora"],
];

const nomesDe = (valor: string) =>
  valor.split("/").map((n) => n.trim()).filter((n) => n && n !== "LIVRE");

async function carregarHistorico(ano: number, mesIndex: number) {
  const { calendar, calendarId } = getCalendar("read");
  const { data } = await calendar.events.list({
    calendarId,
    timeMin: startOfMonthBR(ano, mesIndex - 12),
    timeMax: startOfMonthBR(ano, mesIndex),
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 2500,
  });

  const chaveMesAnterior = new Date(Date.UTC(ano, mesIndex - 1, 1)).toISOString().slice(0, 7);
  const carga: Record<string, Record<string, number>> = {}; // pessoa → função → vezes
  const mesAnterior: Record<string, string>[] = [];

  for (const e of data.items ?? []) {
    if (!(e.summary ?? "").toLowerCase().startsWith("culto")) continue;

    const inicio = e.start?.dateTime ?? e.start?.date ?? "";
    const { fields } = parseDescription(e.description);
    const registro: Record<string, string> = { data: inicio.slice(0, 10) };

    for (const [campo, funcao] of FUNCOES) {
      const nomes = nomesDe(fields[campo]);
      if (!nomes.length) continue;
      registro[campo] = fields[campo];
      for (const nome of nomes) {
        carga[nome] ??= {};
        carga[nome][funcao] = (carga[nome][funcao] ?? 0) + 1;
      }
    }

    if (Object.keys(registro).length > 1 && inicio.startsWith(chaveMesAnterior)) mesAnterior.push(registro);
  }

  return { mesAnterior, carga };
}

// ---------- prompt ----------

type Historico = Awaited<ReturnType<typeof carregarHistorico>>;

function montarPrompt(mes: string, ano: number, cultos: object[], { mesAnterior, carga }: Historico) {
  return `
Você monta a escala de serviço de uma igreja. Retorne APENAS JSON puro (sem markdown, sem comentários).

REGRAS:
1. Preencha SOMENTE os campos listados em "preencher" de cada culto, para TODOS os cultos. Não invente cultos nem ids.
2. Use apenas nomes das LISTAS. Se não houver pessoa disponível para uma função, use "LIVRE".
3. Não repetir a mesma pessoa na mesma função dentro do mês, a menos que seja inevitável.
4. Não repetir quem serviu na mesma função no mês anterior ("mesAnterior").
5. Equilibre pela "cargaUltimos12Meses": prefira quem serviu menos. Ninguém serve mais de 4 vezes no mês, havendo pessoas suficientes.
6. A mesma pessoa não ocupa duas funções no mesmo culto.
7. professoraUp = Maiores, professoraDow = Menores.
8. Para cada semana escolha um conjunto das LISTAS.

LISTAS:
${JSON.stringify({ ...PESSOAS_IA, conjuntos: CONJUNTOS_IA })}

MÊS A MONTAR: ${mes}/${ano}

CULTOS:
${JSON.stringify(cultos)}

HISTÓRICO:
${JSON.stringify({ mesAnterior, cargaUltimos12Meses: carga })}

FORMATO DE SAÍDA:
{
  "conjuntos": { "<id da semana>": "<conjunto>" },
  "cultos": { "<id do culto>": { "porteiro1": "...", "recepcao": "..." } }
}`.trim();
}

// ---------- IA ----------

function extrairJson(text: string) {
  const ini = text.indexOf("{");
  const fim = text.lastIndexOf("}");
  if (ini === -1 || fim < ini) throw new HttpError(502, "A IA não retornou JSON");
  try {
    return JSON.parse(text.slice(ini, fim + 1));
  } catch {
    throw new HttpError(502, "A IA retornou um JSON inválido. Tente novamente.");
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Erros temporários do Gemini: vale tentar de novo. */
const TEMPORARIOS = new Set([429, 500, 502, 503, 504]);
const statusDe = (e: any): number | undefined => e?.statusCode ?? e?.status ?? e?.cause?.statusCode;

/** Respeita o "retry-after" do Google, mas sem esperar demais (entre 1,5s e 6s). */
function esperaDe(e: any, tentativa: number) {
  const header = Number(e?.headers?.get?.("retry-after") ?? e?.rawResponse?.headers?.get?.("retry-after"));
  const ms = Number.isFinite(header) && header > 0 ? header * 1000 : 2000 * tentativa;
  return Math.min(Math.max(ms, 1500), 6000);
}

async function gerarTexto(ai: GoogleGenAI, model: string, prompt: string) {
  const interaction = await ai.interactions.create({ model, input: prompt });
  if (!interaction.output_text) throw new HttpError(502, "Gemini não retornou conteúdo");
  return interaction.output_text;
}

/**
 * Tenta o modelo principal (GEMINI_MODEL) e, se continuar indisponível, o reserva (GEMINI_FALLBACK_MODEL, opcional).
 * Cada modelo recebe 2 tentativas em caso de erro temporário (503, 429...).
 */
async function chamarGemini(prompt: string) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new HttpError(500, "GEMINI_API_KEY ausente");

  const ai = new GoogleGenAI({ apiKey });
  const modelos = [
    process.env.GEMINI_MODEL ?? "gemini-3.8-flash",
    process.env.GEMINI_FALLBACK_MODEL ?? "gemini-3.6-flash"
  ].filter((m): m is string => !!m);
  const TENTATIVAS = 2;

  for (const model of modelos) {
    for (let tentativa = 1; tentativa <= TENTATIVAS; tentativa++) {
      try {
        return extrairJson(await gerarTexto(ai, model, prompt));
      } catch (e: any) {
        if (e instanceof HttpError) throw e; // resposta vazia / JSON inválido: não adianta repetir igual
        const status = statusDe(e);
        if (!status || !TEMPORARIOS.has(status)) throw e;

        console.warn(`[gemini] ${model} indisponível (${status}) — tentativa ${tentativa}/${TENTATIVAS}`);
        if (tentativa < TENTATIVAS) await sleep(esperaDe(e, tentativa));
      }
    }
  }

  throw new HttpError(503, "O Gemini está sobrecarregado no momento. Aguarde alguns instantes e tente novamente.");
}

/** Só passa o que é válido e devolve TODOS os campos pedidos: nome inventado, repetido ou ausente vira "LIVRE". */
function sanitizar(raw: any, cultos: { id: string; preencher: FieldKey[] }[], semanas: Body["semanas"]): AtribuicoesIA {
  const out: AtribuicoesIA = { cultos: {}, conjuntos: {} };

  for (const { id, preencher } of cultos) {
    const bruto = raw?.cultos?.[id] ?? {};
    const usados = new Set<string>(); // a mesma pessoa não ocupa duas funções no mesmo culto

    const campos: Partial<EscalaFields> = {};
    for (const campo of preencher) {
      const valor = bruto[campo];
      const valido = typeof valor === "string" && permitidos(campo).includes(valor) && !usados.has(valor);
      if (valido) usados.add(valor);
      campos[campo] = valido ? valor : "LIVRE"; // escala completa: o que faltar fica visível como LIVRE
    }
    out.cultos[id] = campos;
  }

  for (const { id } of semanas) {
    const conjunto = raw?.conjuntos?.[id];
    if (CONJUNTOS_IA.includes(conjunto)) out.conjuntos[id] = conjunto;
  }
  return out;
}

// ---------- rota ----------

export const POST = apiRoute(async (req) => {
  await requireAuth();

  const { mes, ano, semanas, debug } = (await req.json()) as Body;
  const mesSemAcento = (mes ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
  const mesIndex = MESES.indexOf(mesSemAcento); // "MARÇO" e "MARCO" funcionam
  if (mesIndex === -1 || !ano || !Array.isArray(semanas)) {
    throw new HttpError(400, "mes, ano e semanas são obrigatórios");
  }

  const cultos = semanas.flatMap((w) =>
    w.cultos.map((c) => {
      const dia = diaDaSemana(c.dataISO);
      return {
        id: c.id,
        semana: w.id,
        data: c.data,
        dia: NOMES_DIA[dia] ?? "indefinido",
        nome: c.nome,
        pregador: c.pregador || undefined,
        preencher: camposDoDia(dia),
      };
    }),
  );

  const prompt = montarPrompt(mes, ano, cultos, await carregarHistorico(ano, mesIndex));
  if (debug) return NextResponse.json({ prompt });

  const atribuicoes = sanitizar(await chamarGemini(prompt), cultos, semanas);
  return NextResponse.json({ atribuicoes });
});