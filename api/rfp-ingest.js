// Server-side ingest for the RFP tracker.
//
// The "RFP finder" agent POSTs new / updated bids here in real time. This runs
// with the Supabase service role (bypasses RLS) and is gated by a shared secret
// header, so no per-write human approval is needed — which is exactly what the
// interactive Supabase/HubSpot MCP path could not offer.
//
// Auth:    header  x-ingest-key: <RFP_INGEST_KEY env var>
// POST     body = a single bid object, or { "rfps": [ ... ] }, or a bare array.
// GET      returns { ok, count } — a quick health/debug check.
//
// Dedupe:  a stable id is derived from the portal reference (or title+buyer) so
//          re-posting the same bid updates it instead of duplicating.
// Safety:  human-owned fields (notes, status, eligibility, submitted) are NOT
//          overwritten on an existing row unless the payload sets "force": true.
const { admin } = require('./_lib/util');

// Descriptive fields the finder owns and may refresh on every post.
const DESC_FIELDS = ['title', 'buyer', 'scope', 'vertical', 'portal', 'reference',
  'value', 'emd', 'due_date', 'date', 'link', 'source_sheet'];

function slug(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90); }
function deriveId(it) {
  if (it.id) return String(it.id);
  if (it.reference) return 'rfp-' + slug(it.reference);
  return 'rfp-' + slug((it.title || '') + '-' + (it.buyer || ''));
}
function clean(v) { return typeof v === 'string' ? v.trim() : v; }
function isSubmitted(status, it) { return it.submitted === true || status === 'Submitted'; }

module.exports = async (req, res) => {
  const key = process.env.RFP_INGEST_KEY;
  const got = req.headers['x-ingest-key'] || '';
  if (!key || got !== key) return res.status(401).json({ error: 'unauthorized' });
  const sb = admin();

  if (req.method === 'GET') {
    const { count, error } = await sb.from('rfps').select('id', { count: 'exact', head: true });
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ ok: true, count: count || 0 });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });

  let body = {};
  try { body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); }
  catch (_) { return res.status(400).json({ error: 'bad json' }); }
  const items = Array.isArray(body) ? body
    : (Array.isArray(body.rfps) ? body.rfps
      : ((body.id || body.title || body.reference) ? [body] : []));
  if (!items.length) return res.status(400).json({ error: 'no rfps in body' });
  if (items.length > 500) return res.status(400).json({ error: 'too many (max 500)' });

  const now = new Date().toISOString();
  const out = { inserted: 0, updated: 0, ids: [] };
  for (const raw of items) {
    const it = {};
    Object.keys(raw || {}).forEach(k => { it[k] = clean(raw[k]); });
    const id = deriveId(it);
    if (!id || id === 'rfp-') continue;

    const { data: ex } = await sb.from('rfps').select('data').eq('id', id).limit(1).maybeSingle();
    let data, isNew;
    if (ex && ex.data) {
      isNew = false;
      data = Object.assign({}, ex.data);
      DESC_FIELDS.forEach(k => { if (it[k] != null && it[k] !== '') data[k] = it[k]; });
      if (it.force === true) {
        if (it.status) data.status = it.status;
        if ('eligible' in it) data.eligible = it.eligible;
        if (it.eligibility_reason != null) data.eligibility_reason = it.eligibility_reason;
      }
      data.submitted = !!(data.submitted || isSubmitted(data.status, data));
      data.updated_at = now;
    } else {
      isNew = true;
      const status = it.status || 'Discovered';
      const submitted = isSubmitted(status, it);
      data = {
        id, title: it.title || '', buyer: it.buyer || '', scope: it.scope || it.what || '',
        vertical: it.vertical || '', portal: it.portal || '', reference: it.reference || '',
        value: it.value || '', emd: it.emd || '', due_date: it.due_date || '',
        date: it.date || now.slice(0, 10), link: it.link || '', source_sheet: it.source_sheet || '',
        status, submitted,
        submitted_date: it.submitted_date || (submitted ? (it.date || now.slice(0, 10)) : ''),
        eligible: ('eligible' in it) ? it.eligible : null,
        eligibility_reason: it.eligibility_reason || '',
        notes: it.notes || '',
        created_at: now, updated_at: now
      };
    }
    const row = { id, status: data.status || null, submitted: !!data.submitted, data, updated_at: now };
    const { error } = await sb.from('rfps').upsert(row, { onConflict: 'id' });
    if (error) return res.status(500).json(Object.assign({ error: error.message, atId: id }, out));
    out[isNew ? 'inserted' : 'updated']++;
    out.ids.push(id);
  }
  return res.status(200).json(Object.assign({ ok: true }, out));
};
