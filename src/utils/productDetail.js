// Só os campos presentes no pedido são tocados; texto vazio apaga o valor.
const TEXTOS = ['subcategory', 'brand', 'model', 'sku', 'dimensions', 'deliveryTime', 'warranty', 'returnPolicy'];

function extrairDetalhes(body = {}, limpar = (t) => t) {
  const d = {};
  for (const k of TEXTOS) {
    if (typeof body[k] === 'string') d[k] = limpar(body[k].trim().slice(0, 80)) || null;
  }
  if (body.weightGrams !== undefined) {
    const n = Number(body.weightGrams);
    d.weightGrams = Number.isInteger(n) && n > 0 && n <= 10000000 ? n : null;
  }
  for (const [k, max] of [['wholesalePrice', 100000000], ['wholesaleMinQty', 100000], ['minOrderQty', 100000]]) {
    if (body[k] === undefined) continue;
    const n = Number(body[k]);
    d[k] = n > 0 && n <= max && (k === 'wholesalePrice' || Number.isInteger(n)) ? n : null;
  }
  return d;
}

// Regras de compra: recusa abaixo do mínimo; o preço por grosso só vale se for mais baixo que o actual.
function regrasCompra(unitPrice, qty, d) {
  const minimo = d?.minOrderQty || 1;
  const grosso = d?.wholesalePrice > 0 && d?.wholesaleMinQty > 1 && qty >= d.wholesaleMinQty && d.wholesalePrice < unitPrice;
  return { abaixoDoMinimo: qty < minimo, minimo, unitPrice: grosso ? d.wholesalePrice : unitPrice };
}

module.exports = { extrairDetalhes, regrasCompra };
