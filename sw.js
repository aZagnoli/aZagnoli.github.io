
'use strict';

const INDICE = '/cofre/indice.bin';
const BLOBS = 'cofre-v1-blobs';
const META = 'cofre-v1-meta';
const PASSAM = new Set(['/sw.js', '/robots.txt', '/.nojekyll', '/404.html']);
const DE_CADA_VEZ = 6;
const VALIDADE_INDICE = 60 * 1000;
const ESPERA_REDE = 3000;

let chaveMem = null;
let indiceMem = null;
let indiceValidadoEm = 0;
let carregandoIndice = null;
let enchendo = null;

function abrirBanco() {
  return new Promise((ok, falha) => {
    const pedido = indexedDB.open('cofre-v1', 1);
    pedido.onupgradeneeded = () => pedido.result.createObjectStore('chaves');
    pedido.onsuccess = () => ok(pedido.result);
    pedido.onerror = () => falha(pedido.error);
  });
}

async function banco(modo, operacao) {
  const db = await abrirBanco();
  try {
    return await new Promise((ok, falha) => {
      const tx = db.transaction('chaves', modo);
      const pedido = operacao(tx.objectStore('chaves'));
      tx.oncomplete = () => ok(pedido.result);
      tx.onerror = tx.onabort = () => falha(tx.error);
    });
  } finally {
    db.close();
  }
}

async function chave() {
  if (!chaveMem) {
    try {
      chaveMem = (await banco('readonly', (loja) => loja.get('atual'))) || null;
    } catch {
      chaveMem = null;
    }
  }
  if (chaveMem && chaveMem.expira && chaveMem.expira <= Date.now()) {
    await trancar({ motivo: 'expirou' });
    return null;
  }
  return chaveMem ? chaveMem.chave : null;
}

async function trancar({ exceto = null, motivo = null, recarregar = false } = {}) {
  chaveMem = null;
  indiceMem = null;
  indiceValidadoEm = 0;
  try {
    await banco('readwrite', (loja) => {
      if (motivo) loja.put(motivo, 'aviso');
      return loja.delete('atual');
    });
  } catch {}
  await caches.delete(BLOBS);
  await caches.delete(META);
  if (!recarregar) return;
  for (const aba of await self.clients.matchAll({ type: 'window' })) {
    if (aba.id !== exceto) aba.navigate(aba.url).catch(() => {});
  }
}

async function decifrar(aes, selado) {
  if (selado[0] !== 1) throw new Error('formato desconhecido');
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: selado.subarray(1, 13) }, aes, selado.subarray(13));
}

function inflar(dados) {
  const fluxo = new Blob([dados]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Response(fluxo).arrayBuffer();
}

function comPrazo(promessa, ms) {
  return Promise.race([
    promessa,
    new Promise((_, falha) => setTimeout(() => falha(new Error('prazo')), ms)),
  ]);
}

async function lerIndice(aes, resposta) {
  const claro = await decifrar(aes, new Uint8Array(await resposta.arrayBuffer()));
  return JSON.parse(new TextDecoder().decode(await inflar(claro)));
}

async function buscarIndice(aes, prazo) {
  const meta = await caches.open(META);
  try {
    const resposta = await comPrazo(fetch(INDICE, { cache: 'no-cache' }), prazo);
    if (!resposta.ok) throw new Error('indice ' + resposta.status);
    const bruto = await lerIndice(aes, resposta.clone());
    await meta.put(INDICE, resposta);
    return bruto;
  } catch (erro) {
    if (erro && erro.name === 'OperationError') throw erro;
    const guardada = await meta.match(INDICE);
    if (!guardada) throw erro;
    return lerIndice(aes, guardada);
  }
}

function montarIndice(bruto, antigo) {
  const atual = new Map(Object.entries(bruto.arquivos));
  const reserva = new Map(Object.entries(bruto.anteriores || {}));
  if (antigo && antigo.versao !== bruto.versao) {
    for (const [url, e] of antigo.atual) if (!atual.has(url) && !reserva.has(url)) reserva.set(url, e);
  }
  const nomes = [...new Set([...atual.values()].map((e) => e.b))];
  return { versao: bruto.versao, atual, reserva, nomes };
}

async function indice(aes, fresco) {
  const vencido = !indiceMem || (fresco && Date.now() - indiceValidadoEm > VALIDADE_INDICE);
  if (!vencido) return indiceMem;
  if (!carregandoIndice) {
    carregandoIndice = (async () => {
      const bruto = await buscarIndice(aes, indiceMem ? ESPERA_REDE : ESPERA_REDE * 2);
      indiceMem = montarIndice(bruto, indiceMem);
      indiceValidadoEm = Date.now();
      return indiceMem;
    })().finally(() => {
      carregandoIndice = null;
    });
  }
  try {
    return await carregandoIndice;
  } catch (erro) {
    if (indiceMem && !(erro && erro.name === 'OperationError')) return indiceMem;
    throw erro;
  }
}

async function baixarBlob(nome) {
  const url = '/cofre/' + nome;
  const cache = await caches.open(BLOBS);
  const guardado = await cache.match(url);
  if (guardado) return { selado: new Uint8Array(await guardado.arrayBuffer()), guardado: true };
  const resposta = await fetch(url);
  if (!resposta.ok) throw Object.assign(new Error('blob ' + resposta.status), { status: resposta.status });
  await cache.put(url, resposta.clone());
  return { selado: new Uint8Array(await resposta.arrayBuffer()), guardado: false };
}

async function conteudo(aes, entrada) {
  let { selado, guardado } = await baixarBlob(entrada.b);
  let claro;
  try {
    claro = await decifrar(aes, selado);
  } catch (erro) {
    if (!guardado) throw erro;
    await (await caches.open(BLOBS)).delete('/cofre/' + entrada.b);
    ({ selado } = await baixarBlob(entrada.b));
    claro = await decifrar(aes, selado);
  }
  return entrada.z ? inflar(claro) : claro;
}

function procurar(ind, caminho, navegacao) {
  return ind.atual.get(caminho) || (navegacao ? null : ind.reserva.get(caminho)) || null;
}

function normalizar(caminho) {
  return caminho.endsWith('/index.html') ? caminho.slice(0, -'index.html'.length) : caminho;
}

async function servir(evento, pedido, url) {
  const navegacao = pedido.mode === 'navigate';
  const aes = await chave();
  if (!aes) return fetch(pedido);

  let ind;
  try {
    ind = await indice(aes, navegacao);
  } catch (erro) {
    if (erro && erro.name === 'OperationError') await trancar({ motivo: 'senha-mudou' });
    return fetch(pedido);
  }

  const caminho = normalizar(url.pathname);
  let entrada = procurar(ind, caminho, navegacao);
  if (!entrada && !caminho.endsWith('/') && ind.atual.has(caminho + '/')) {
    return Response.redirect(url.origin + caminho + '/' + url.search, 301);
  }
  if (!entrada) return fetch(pedido);

  if (navegacao) evento.waitUntil(encher().catch(() => {}));

  try {
    let corpo;
    try {
      corpo = await conteudo(aes, entrada);
    } catch (erro) {
      if (!(erro && erro.status === 404)) throw erro;
      indiceValidadoEm = 0;
      ind = await indice(aes, true);
      entrada = procurar(ind, caminho, navegacao);
      if (!entrada) return fetch(pedido);
      corpo = await conteudo(aes, entrada);
    }
    return new Response(pedido.method === 'HEAD' ? null : corpo, {
      status: 200,
      headers: { 'Content-Type': entrada.t, 'X-Content-Type-Options': 'nosniff' },
    });
  } catch {
    const capa = ind.atual.get('/');
    if (navegacao && capa && capa !== entrada) {
      try {
        return new Response(await conteudo(aes, capa), { headers: { 'Content-Type': capa.t } });
      } catch {}
    }
    return new Response('Sem conexão, e este arquivo ainda não estava guardado para leitura offline.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

self.addEventListener('fetch', (evento) => {
  const pedido = evento.request;
  if (pedido.method !== 'GET' && pedido.method !== 'HEAD') return;
  const url = new URL(pedido.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/cofre/') || PASSAM.has(url.pathname)) return;
  if (indiceMem) {
    const caminho = normalizar(url.pathname);
    if (!indiceMem.atual.has(caminho) && !indiceMem.reserva.has(caminho) && !indiceMem.atual.has(caminho + '/')) return;
  }
  evento.respondWith(servir(evento, pedido, url));
});

async function avisar(mensagem) {
  for (const aba of await self.clients.matchAll({ includeUncontrolled: true })) aba.postMessage(mensagem);
}

async function guardados() {
  const cache = await caches.open(BLOBS);
  return new Set((await cache.keys()).map((p) => new URL(p.url).pathname.slice('/cofre/'.length)));
}

async function estado() {
  const aes = await chave();
  let ind = null;
  if (aes) {
    try {
      ind = await indice(aes, false);
    } catch {}
  }
  if (!ind) return { tipo: 'estado', versao: null, guardadas: 0, total: 0, completo: false, enchendo: Boolean(enchendo) };
  const tem = await guardados();
  const guardadas = ind.nomes.filter((n) => tem.has(n)).length;
  return {
    tipo: 'estado',
    versao: ind.versao,
    guardadas,
    total: ind.nomes.length,
    completo: guardadas >= ind.nomes.length,
    enchendo: Boolean(enchendo),
  };
}

async function encher() {
  if (enchendo) return enchendo;
  enchendo = (async () => {
    const aes = await chave();
    if (!aes) return;
    const ind = await indice(aes, false);
    const cache = await caches.open(BLOBS);
    const tem = await guardados();
    const validos = new Set([...ind.nomes, ...[...ind.reserva.values()].map((e) => e.b)]);
    for (const nome of tem) {
      if (!validos.has(nome)) {
        await cache.delete('/cofre/' + nome);
        tem.delete(nome);
      }
    }
    const faltam = ind.nomes.filter((n) => !tem.has(n));
    let falharam = 0;
    for (let i = 0; i < faltam.length; i += DE_CADA_VEZ) {
      await Promise.all(
        faltam.slice(i, i + DE_CADA_VEZ).map(async (nome) => {
          try {
            const resposta = await fetch('/cofre/' + nome);
            if (resposta.ok) await cache.put('/cofre/' + nome, resposta);
            else falharam++;
          } catch {
            falharam++;
          }
        }),
      );
      await avisar(await estado());
    }
    await avisar({ ...(await estado()), tipo: 'pronto', falharam });
  })().finally(() => {
    enchendo = null;
  });
  return enchendo;
}

self.addEventListener('install', (evento) => {
  evento.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (evento) => {
  evento.waitUntil(self.clients.claim());
});

self.addEventListener('message', (evento) => {
  const dados = evento.data || {};
  const origem = evento.source;
  const responder = (mensagem) => {
    if (evento.ports && evento.ports[0]) evento.ports[0].postMessage(mensagem);
    else if (origem) origem.postMessage(mensagem);
  };
  switch (dados.tipo) {
    case 'estado':
      evento.waitUntil(estado().then(responder));
      break;
    case 'guardar-tudo':
      evento.waitUntil(encher());
      break;
    case 'esquecer':
      evento.waitUntil((async () => {
        await caches.delete(BLOBS);
        await avisar(await estado());
      })());
      break;
    case 'cofre:chave':
      chaveMem = null;
      indiceMem = null;
      indiceValidadoEm = 0;
      evento.waitUntil((async () => {
        await self.clients.claim();
        responder({ tipo: 'cofre:chave', destrancado: Boolean(await chave()) });
      })());
      break;
    case 'cofre:trancar':
      evento.waitUntil(trancar({ exceto: origem && origem.id, recarregar: true }));
      break;
    case 'cofre:situacao':
      evento.waitUntil(chave().then((aes) => responder({
        tipo: 'cofre:situacao',
        destrancado: Boolean(aes),
        expira: (chaveMem && chaveMem.expira) || null,
      })));
      break;
  }
});
