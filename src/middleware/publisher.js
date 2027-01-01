'use strict';
// Mostra o nome escolhido em «Publicar como» no lugar do bazar, em qualquer resposta que traga a publicação.
function assinar(v) {
  if (Array.isArray(v)) return v.forEach(assinar);
  if (!v || Object.getPrototypeOf(v) !== Object.prototype) return;
  const produto = v.price !== undefined;
  // Publicação de comunidade assinada: mostra o nome escolhido em vez do autor.
  if (v.publisherName && v.communityId && v.author) v.author = { id: null, name: v.publisherName, avatarUrl: v.author.name === v.publisherName ? v.author.avatarUrl || null : null };
  if (v.publisherName && (v.bazarId === null || (!produto && (v.bazarId || v.bazar)))) {
    // Publicação assinada: sai sem loja, mesmo as antigas que ficaram gravadas com bazarId.
    const foto = v.seller && v.seller.name === v.publisherName ? v.seller.avatarUrl || null : null;
    v.bazarId = null;
    v.bazar = { id: null, name: v.publisherName, slug: `autor-${v.sellerId || v.seller?.id}`, logoUrl: foto };
  } else if (v.publisherName && v.bazar) v.bazar = { ...v.bazar, name: v.publisherName, logoUrl: null };
  Object.values(v).forEach(assinar);
}
module.exports = (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => { assinar(body); return json(body); };
  next();
};
