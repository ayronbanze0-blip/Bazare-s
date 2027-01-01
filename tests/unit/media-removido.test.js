'use strict';
const test = require('node:test');
const assert = require('node:assert');
const cloudinary = require('cloudinary').v2;
const { deleteFromCloud } = require('../../src/services/uploadService');

test('apagar media limpa a CDN e encontra vídeos', async () => {
  const chamadas = [];
  cloudinary.uploader.destroy = async (id, o) => { chamadas.push(o); return { result: o.resource_type === 'video' ? 'ok' : 'not found' }; };
  await deleteFromCloud('v1');
  assert.deepStrictEqual(chamadas.map((c) => [c.resource_type, c.invalidate]), [['image', true], ['video', true]]);
});
