'use strict';
// Quem pode fazer o quê numa empresa. O proprietário (dono do perfil) pode tudo; só ele gere a equipa.
const PERMISSOES = {
  ADMIN: ['editarPerfil', 'publicar', 'publicidade', 'recrutar'],
  EDITOR: ['publicar'],
  PUBLICIDADE: ['publicidade'],
  RECRUTADOR: ['recrutar'],
  // Papéis anteriores: mantêm o que já permitiam (GESTOR) ou nada (VENDEDOR).
  GESTOR: ['editarPerfil', 'publicar', 'publicidade'],
  VENDEDOR: [],
};
const TODAS = ['gerirEquipa', 'editarPerfil', 'publicar', 'publicidade', 'recrutar'];
const PAPEIS = Object.keys(PERMISSOES);
const permissoesDe = (papel) => (papel === 'PROPRIETARIO' ? TODAS : Object.prototype.hasOwnProperty.call(PERMISSOES, papel) ? PERMISSOES[papel] : []);
const pode = (papel, permissao) => permissoesDe(papel).includes(permissao);
module.exports = { PAPEIS, permissoesDe, pode };
