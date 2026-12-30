'use strict';
// Mostra o nome escolhido em «Publicar como» no lugar do bazar, em qualquer resposta que traga a publicação.
function assinar(v) {
  if (Array.isArray(v)) return v.forEach(assinar);
  if (!v || Object.getPrototypeOf(v) !== Object.prototype) return;
  if (v.publisherName && v.bazarId === null) v.bazar = { id: null, name: v.publisherName, slug: `autor-${v.sellerId}`, logoUrl: null };
  else if (v.publisherName && v.bazar) v.bazar = { ...v.bazar, name: v.publisherName, logoUrl: null };
  Object.values(v).forEach(assinar);
}
module.exports = (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => { assinar(body); return json(body); };
  next();
};
