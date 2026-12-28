// POST /api/registro — CERRADO el 2026-12-28.
// El registro antiguo de clientes ya no se usa: el cliente entra con la app oficial
// de Home Assistant. El código anterior está en el historial de git (commit 1f2759c).
module.exports = function handler(req, res) {
  return res.status(410).json({ error: 'El registro por esta vía está cerrado. Contacta con Domotekan.' });
};
