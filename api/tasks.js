// Vercel Serverless Function: /api/tasks  (projeto Ultragaz)
// GET  /api/tasks                    -> { tasks, updatedAt }
// GET  /api/tasks?comments=<pageId>  -> { updates: [{ date, text }] }   (histórico = comentários da página)
// POST /api/tasks  { action: 'update' | 'comment' | 'create', ... }      -> estado atualizado (update/create)
//
// Fonte única: Notion, database "Tasks List", filtrada pela relação Companies = Ultragaz.
// Variável de ambiente: NOTION_TOKEN (integração com acesso à database e
// capacidade de ler e inserir comentários).
//
// Derivado da função da Iconic, com duas proteções a mais:
//  1) update/comment/histórico só valem para páginas que estão na Tasks List E
//     pertencem à Ultragaz (a versão original aceitava qualquer pageId válido);
//  2) POST só é aceito quando o Origin é o próprio domínio do dashboard.
// Não há autenticação de usuário: quem abre o dashboard pode editar as tarefas.

const NOTION = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
const TASKS_DB = '3b9ef5854ef380ec84e0d4cc4c8fe98a';
const COMPANY_ID = '24def585-4ef3-8079-a874-d02c63bdb656'; // Ultragaz (Companies)
const OWNERS = ['Parceiro', 'Hubii', 'Ambos'];
const STATUSES = ['Backlog', 'To-Do', 'Waiting', 'On Going', 'Paused', 'Done'];
const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const COMPANY_FILTER = { property: 'Companies', relation: { contains: COMPANY_ID } };
const norm = (id) => String(id || '').replace(/-/g, '').toLowerCase();

async function notion(token, method, path, body) {
  const r = await fetch(`${NOTION}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  if (!r.ok) {
    console.error('[tasks] notion', r.status, j && j.code);
    throw new Error('notion ' + r.status);
  }
  return j;
}

async function queryAll(token, dbId, body) {
  const out = [];
  let cursor = null;
  do {
    const j = await notion(token, 'POST', `/databases/${dbId}/query`, {
      ...body, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}),
    });
    out.push(...(j.results || []));
    cursor = j.has_more ? j.next_cursor : null;
  } while (cursor && out.length < 1000);
  return out;
}

const plain = (arr) => (Array.isArray(arr) ? arr.map((t) => t.plain_text || '').join('') : '').trim();

function dayLabel(iso) {
  const d = new Date(new Date(iso).getTime() - 3 * 3600 * 1000); // horário de Brasília
  return String(d.getUTCDate()).padStart(2, '0') + '-' + MESES[d.getUTCMonth()];
}

function mapTask(p) {
  const props = p.properties || {};
  return {
    title: plain(props['Nome da tarefa'] && props['Nome da tarefa'].title),
    status: props.Status && props.Status.status ? props.Status.status.name : 'Backlog',
    owner: props.Owner && props.Owner.select ? props.Owner.select.name : null,
    week: props.Week && typeof props.Week.number === 'number' ? props.Week.number : null,
    url: p.url,
  };
}

async function readState(token) {
  const raw = await queryAll(token, TASKS_DB, {
    filter: COMPANY_FILTER,
    sorts: [{ timestamp: 'created_time', direction: 'ascending' }],
  });
  const tasks = {};
  raw.forEach((p, i) => { tasks[p.id] = { ...mapTask(p), order: i }; });
  return { tasks, updatedAt: new Date().toISOString() };
}

// A página precisa estar na Tasks List, não arquivada e ligada à Ultragaz.
async function assertOwnTask(token, pageId) {
  const p = await notion(token, 'GET', `/pages/${pageId}`);
  const dbId = p.parent && p.parent.database_id;
  const rel = (p.properties && p.properties.Companies && p.properties.Companies.relation) || [];
  const ok = !p.archived && !p.in_trash
    && norm(dbId) === norm(TASKS_DB)
    && rel.some((r) => norm(r.id) === norm(COMPANY_ID));
  if (!ok) { const e = new Error('forbidden'); e.status = 403; throw e; }
}

async function fetchUpdates(token, pageId) {
  const j = await notion(token, 'GET', `/comments?block_id=${pageId}&page_size=100`);
  return (j.results || []).map((c) => ({ date: dayLabel(c.created_time), text: plain(c.rich_text) }));
}

async function addComment(token, pageId, text) {
  await notion(token, 'POST', '/comments', {
    parent: { page_id: pageId },
    rich_text: [{ type: 'text', text: { content: text } }],
  });
}

const str = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const longStr = (v, max) => String(v == null ? '' : v).replace(/\r/g, '').trim().slice(0, max);

function sameOrigin(req) {
  const origin = req.headers && req.headers.origin;
  if (!origin) return true; // chamadas sem Origin (ex.: curl) não são de navegador
  try { return new URL(origin).host === req.headers.host; } catch (e) { return false; }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const token = process.env.NOTION_TOKEN;
  if (!token) return res.status(503).json({ error: 'armazenamento não configurado' });

  try {
    if (req.method === 'GET') {
      const pid = req.query && req.query.comments;
      if (pid) {
        if (!UUID_RE.test(pid)) return res.status(400).json({ error: 'pageId inválido' });
        await assertOwnTask(token, pid);
        return res.status(200).json({ updates: await fetchUpdates(token, pid) });
      }
      return res.status(200).json(await readState(token));
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'método não permitido' });
    if (!sameOrigin(req)) return res.status(403).json({ error: 'origem não permitida' });

    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
    if (!body || typeof body !== 'object') return res.status(400).json({ error: 'corpo inválido' });

    if (body.action === 'update') {
      if (typeof body.pageId !== 'string' || !UUID_RE.test(body.pageId)) return res.status(400).json({ error: 'pageId inválido' });
      const props = {};
      if (body.status !== undefined) {
        if (!STATUSES.includes(body.status)) return res.status(400).json({ error: 'status inválido' });
        props.Status = { status: { name: body.status } };
      }
      if (body.owner !== undefined) {
        if (!OWNERS.includes(body.owner)) return res.status(400).json({ error: 'responsável inválido' });
        props.Owner = { select: { name: body.owner } };
      }
      await assertOwnTask(token, body.pageId);
      if (Object.keys(props).length) await notion(token, 'PATCH', `/pages/${body.pageId}`, { properties: props });
      return res.status(200).json(await readState(token));
    }

    if (body.action === 'comment') {
      if (typeof body.pageId !== 'string' || !UUID_RE.test(body.pageId)) return res.status(400).json({ error: 'pageId inválido' });
      const text = longStr(body.text, 2000);
      if (!text) return res.status(400).json({ error: 'texto obrigatório' });
      await assertOwnTask(token, body.pageId);
      await addComment(token, body.pageId, text);
      return res.status(200).json({ ok: true });
    }

    if (body.action === 'create') {
      const title = str(body.title, 160);
      if (!title) return res.status(400).json({ error: 'título obrigatório' });
      const owner = OWNERS.includes(body.owner) ? body.owner : 'Hubii';
      const status = STATUSES.includes(body.status) ? body.status : 'Backlog';
      const properties = {
        'Nome da tarefa': { title: [{ type: 'text', text: { content: title } }] },
        Status: { status: { name: status } },
        Owner: { select: { name: owner } },
        Companies: { relation: [{ id: COMPANY_ID }] },
      };
      if (Number.isInteger(body.week) && body.week >= 1 && body.week <= 60) properties.Week = { number: body.week };
      const page = await notion(token, 'POST', '/pages', { parent: { database_id: TASKS_DB }, properties });
      const note = longStr(body.note, 2000);
      if (note) await addComment(token, page.id, note);
      return res.status(200).json(await readState(token));
    }

    return res.status(400).json({ error: 'ação desconhecida' });
  } catch (err) {
    if (err && err.status === 403) return res.status(403).json({ error: 'tarefa não pertence a este projeto' });
    console.error('[tasks] exception', err && err.message);
    return res.status(502).json({ error: 'falha ao acessar o Notion' });
  }
}
