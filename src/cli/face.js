// Everything shown is written as text. Others choose much of it: none of it is ever read as HTML.
const REFRESH_MS = 3000;
const TOKEN = 'nectary-token';
const MARKS = { run: '●', wait: '◌', good: '✓', bad: '✕', off: '·' };
const MARK_OF = { queued: 'wait', leased: 'wait', running: 'run', done: 'good', failed: 'bad', lost: 'bad', expired: 'bad', cancelled: 'off', closed: 'off' };
const at = (id) => document.getElementById(id);

// ---- what a person reads ----

/**
 * The texts that more than one page says. `texts`, by the name the pages call them by; where one counts, the first of the
 * two is for `n` = 1. `said`: sentences that come ready made in English from the programs of Nectary, with the parts that
 * change between braces; a part with the name of a list, whatever number it ends in, is itself told by that list.
 */
const SHARED = {
  texts: {
    language_other: { en: 'Español', es: 'English' },
    keeper: { en: 'Name for a password keeper', es: 'Nombre para el gestor de contraseñas' },
    log_out: { en: 'Log out', es: 'Salir' },
    code: { en: 'Code', es: 'Código' },
    password: { en: 'Password', es: 'Contraseña' },
    set_password: { en: 'Set it and go in', es: 'Guardar y entrar' },
    go_in: { en: 'Go in', es: 'Entrar' },
    pages_here: { en: 'Pages of this machine', es: 'Páginas de esta máquina' },
    place_queen: { en: 'Queen', es: 'Queen' },
    place_node: { en: 'Node', es: 'Nodo' },
    place_worker: { en: 'Worker', es: 'Worker' },
    jobs: { en: 'Jobs', es: 'Jobs' },

    copy: { en: 'Copy', es: 'Copiar' },
    copied: { en: 'Copied', es: 'Copiado' },
    select_it: { en: 'Select it', es: 'Selecciónalo' },
    make_line: { en: 'Make its line', es: 'Crear su línea' },
    take_back: { en: 'Take back', es: 'Retirar' },
    coming: { en: 'waiting for it to come in', es: 'esperando a que entre' },
    paste_this: { en: 'Paste this in a terminal of {name}, a Mac or Linux:', es: 'Pega esto en un terminal de {name}, Mac o Linux:' },

    lost_browser: { en: 'This browser is not let in yet, or not any more. On this machine run: {command}', es: 'Este navegador aún no tiene acceso, o ya no lo tiene. En esta máquina, ejecuta: {command}' },
    nothing_answers: { en: 'Nothing answers here now. What is shown is from before. To start it again, on this machine run: {command}', es: 'Aquí no responde nada ahora. Lo que ves es de antes. Para arrancarlo otra vez, en esta máquina, ejecuta: {command}' },
    from_before: { en: '{silent} What is shown is from before.', es: '{silent} Lo que ves es de antes.' },

    ago: { en: '{time} ago', es: 'hace {time}' },
    time_s: { en: '{s}s', es: '{s} s' },
    time_m: { en: '{m}m {s}s', es: '{m} min {s} s' },
    time_h: { en: '{h}h {m}m', es: '{h} h {m} min' },
    time_d: { en: '{d}d {h}h', es: '{d} d {h} h' },
    decimal: { en: '.', es: ',' },
    or: { en: ' or ', es: ' o ' },
    and: { en: ' and ', es: ' y ' },
    nothing: { en: 'nothing', es: 'nada' },
    ready: { en: 'ready', es: 'listo' },
    busy: { en: 'busy', es: 'ocupado' },
    never_seen: { en: 'never seen', es: 'nunca visto' },
    free_slots: { en: ['{n} free slot', '{n} free slots'], es: ['{n} hueco libre', '{n} huecos libres'] },

    kind_command: { en: 'command', es: 'comando' },
    kind_agent: { en: 'agent', es: 'agente' },
    state_queued: { en: 'queued', es: 'en cola' },
    state_leased: { en: 'leased', es: 'asignado' },
    state_running: { en: 'running', es: 'en marcha' },
    state_done: { en: 'done', es: 'terminado' },
    state_failed: { en: 'failed', es: 'fallido' },
    state_lost: { en: 'lost', es: 'perdido' },
    state_expired: { en: 'expired', es: 'caducado' },
    state_cancelled: { en: 'cancelled', es: 'cancelado' },
    state_closed: { en: 'closed', es: 'cerrado' },
    status_done: { en: 'done', es: 'terminado' },
    status_failed: { en: 'failed', es: 'fallido' },
    status_refused: { en: 'refused', es: 'rechazado' },
    status_timeout: { en: 'timeout', es: 'sin tiempo' },
  },
  said: {
    reason: [
      { en: 'the worker could not open the job: it was not sealed for it', es: 'el worker no pudo abrir el job: no estaba sellado para él' },
      { en: 'the worker does not work for this queen', es: 'el worker no trabaja para esta queen' },
      { en: 'the worker does not run this kind of job for this queen', es: 'el worker no ejecuta este tipo de job para esta queen' },
      { en: 'the worker has none of the agent CLIs the job asks for, or not the model', es: 'el worker no tiene ninguna de las CLI de agente que pide el job, o no tiene el modelo' },
      { en: 'the worker does not allow the image, or the setup the job brings, or what the setup made is over its limits', es: 'el worker no permite la imagen, o el setup que trae el job, o lo que hizo el setup pasa de sus límites' },
      { en: 'the worker does not allow the sandbox the job needs for this queen, or gives its jobs no Docker of their own', es: 'el worker no permite a esta queen el sandbox que necesita el job, o no da a sus jobs un Docker propio' },
      { en: 'the worker does not let a job reach the hosts this one needs', es: 'el worker no deja que un job llegue a los hosts que necesita este' },
      { en: 'the worker does not give a job the hardware this one needs', es: 'el worker no da a un job el hardware que necesita este' },
      { en: 'the job asks for more time or output than the worker allows', es: 'el job pide más tiempo o más salida de lo que permite el worker' },
      { en: 'an input could not be fetched', es: 'no se pudo descargar una entrada' },
      { en: 'an input did not match its hash', es: 'una entrada no coincide con su hash' },
      { en: 'the agent crashed or exited with an error', es: 'el agente se cayó o acabó con error' },
      { en: 'the agent ended with no message and no files', es: 'el agente acabó sin mensaje y sin archivos' },
      { en: 'the command exited with an error', es: 'el comando acabó con error' },
      { en: 'out/ was over the size limit, so no files came back', es: 'out/ pasaba del límite de tamaño, así que no volvió ningún archivo' },
      { en: 'the output held a secret of the worker, so it was not sent', es: 'la salida contenía un secreto del worker, así que no se envió' },
      { en: 'the agent CLI on the worker is not logged in', es: 'la CLI de agente del worker no tiene la sesión iniciada' },
      { en: 'the model provider rate-limited the worker', es: 'el proveedor del modelo limitó el uso al worker' },
      { en: 'it was cancelled', es: 'se canceló' },
      { en: 'the worker failed on its side', es: 'falló el propio worker' },
      { en: 'it ran past its time limit (max_wall_s)', es: 'se pasó de su límite de tiempo (max_wall_s)' },
    ],
  },
};

const LANGUAGE = 'nectary-language';
let language = 'en';
/** The texts and sentences of the page itself, in the shape of `SHARED`. */
let own = { texts: {}, said: {} };
const written = new Map();

const fill = (text, values) => text.replace(/\{(\w+)\}/g, (whole, name) => values[name] ?? whole);

/** The text of that name, in the language of the page. */
function say(name, values = {}) {
  const text = (own.texts[name] ?? SHARED.texts[name])[language];
  return fill(Array.isArray(text) ? text[values.n === 1 ? 0 : 1] : text, values);
}

/** The word for one of a closed list, such as a state. One that has none here is of a newer program, and stays as it is. */
const wordFor = (list, value) => ((own.texts[`${list}_${value}`] ?? SHARED.texts[`${list}_${value}`]) === undefined ? value : say(`${list}_${value}`));

const upper = (text) => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;

/** A time as the programs write it, "1m 30s" or "1.5s", as this page writes its own. */
const timeSaid = (text) => (language === 'en' ? text : text.replace(/(\d+)(?:\.(\d+))?(ms|s|m|h)\b/g, (_whole, ones, part, unit) => `${ones}${part === undefined ? '' : `${say('decimal')}${part}`} ${unit === 'm' ? 'min' : unit}`));

/** Matches what was made from `en`, with its parts by name. */
function shapeOf(en, lists) {
  const part = (name) => (name.replace(/\d+$/, '') in lists ? '.+' : name.startsWith('time') ? '[\\d.]+(?:ms|s|m|h)(?: \\d+[ms])?' : '.+?');
  return new RegExp(`^${en.split(/(\{\w+\})/).map((one, index) => (index % 2 === 0 ? one.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&') : `(?<${one.slice(1, -1)}>${part(one.slice(1, -1))})`)).join('')}$`, 's');
}

/** A sentence that came ready made in English, in the language of the page. One that no pair of that list made stays as it came. */
function retold(text, list) {
  if (language === 'en') return text;
  const lists = { ...SHARED.said, ...own.said };
  for (const pair of lists[list]) {
    const parts = shapeOf(pair.en, lists).exec(text)?.groups;
    if (text !== pair.en && parts === undefined) continue;
    const told = Object.entries(parts ?? {}).map(([name, value]) => {
      const inside = name.replace(/\d+$/, '');
      return [name, inside in lists ? retold(value, inside) : name.startsWith('time') ? timeSaid(value) : value];
    });
    return fill(pair[language], Object.fromEntries(told));
  }
  return text;
}

/** Writes what is always on the page. The text of an element goes before whatever else is in it. */
function write() {
  document.documentElement.lang = language;
  for (const element of document.querySelectorAll('[data-text], [data-label], [data-hint]')) {
    const { text, label, hint } = element.dataset;
    if (label !== undefined) element.ariaLabel = say(label);
    if (hint !== undefined) element.placeholder = say(hint);
    if (text === undefined) continue;
    if (!written.has(element)) {
      written.set(element, document.createTextNode(''));
      element.prepend(written.get(element));
    }
    written.get(element).data = say(text, element.dataset);
  }
  // Named in the language it is in, for whoever cannot read this one.
  at('language').lang = language === 'es' ? 'en' : 'es';
}

/**
 * Has the page speak the language that was chosen on this browser, or else that of the browser. `texts`: its own.
 * `again`: draws all that it writes itself, once another is chosen.
 */
function speak(texts, again) {
  own = texts;
  // Another page of this machine is another place to the browser, with nothing of what was chosen here: it comes in the address.
  const brought = new URLSearchParams(location.search).get('language');
  if (brought === 'en' || brought === 'es') localStorage.setItem(LANGUAGE, brought);
  const chosen = localStorage.getItem(LANGUAGE);
  language = chosen === 'en' || chosen === 'es' ? chosen : /^es\b/i.test(navigator.language ?? '') ? 'es' : 'en';
  write();
  at('language').addEventListener('click', () => {
    language = language === 'es' ? 'en' : 'es';
    localStorage.setItem(LANGUAGE, language);
    lookAgain = 0;
    write();
    return again();
  });
}

function make(tag, name, ...inside) {
  const element = document.createElement(tag);
  if (name) element.className = name;
  element.append(...inside.filter((one) => one !== null && one !== undefined && one !== ''));
  return element;
}

function button(id, name, text, act) {
  const element = make('button', name, text);
  element.id = id;
  element.type = 'button';
  element.addEventListener('click', act);
  return element;
}

function notice(text) {
  at('notice').textContent = text;
  at('notice').hidden = text === '';
}

const marked = (mark, text) => make('span', mark, `${MARKS[mark]} ${text}`);
const stated = (state) => marked(MARK_OF[state] ?? 'off', wordFor('state', state));

function took(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return say('time_s', { s });
  if (s < 3600) return say('time_m', { m: Math.floor(s / 60), s: s % 60 });
  if (s < 86400) return say('time_h', { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) });
  return say('time_d', { d: Math.floor(s / 86400), h: Math.floor((s % 86400) / 3600) });
}

const ago = (ms) => say('ago', { time: took(ms) });

function bytes(count) {
  if (count < 1024) return `${count} B`;
  if (count < 1024 ** 2) return `${Math.ceil(count / 1024)} KB`;
  const [most, unit] = count < 1024 ** 3 ? [1024 ** 2, 'MB'] : [1024 ** 3, 'GB'];
  return `${(count / most).toFixed(1).replace('.', say('decimal'))} ${unit}`;
}

/** A line to paste in a terminal, with a button that copies it. */
function toCopy(id, line) {
  const code = make('code', '', line);
  code.id = id;
  const copy = button(`copy ${id}`, '', say('copy'), async () => {
    try {
      await navigator.clipboard.writeText(line);
      copy.textContent = say('copied');
    } catch {
      copy.textContent = say('select_it');
    }
  });
  return make('div', 'copy', code, copy);
}

/**
 * The calls of a page of this machine. A browser is let in by the address that `command` opens: what comes
 * after its # is good once, for a token kept here, so that from then on the bare address is enough.
 */
function local(command) {
  let entered = null;
  const enter = async () => {
    const ticket = location.hash.slice(1);
    if (ticket === '') return;
    // Out of the address bar, and so out of the history and of a screen that is shared.
    history.replaceState(null, '', location.pathname);
    const response = await fetch('enter', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket }) });
    if (response.ok) localStorage.setItem(TOKEN, (await response.json()).token);
  };
  const ask = async (method, path, body) => {
    const response = await (entered ??= enter())
      .then(() =>
        fetch(path, {
          method,
          headers: { authorization: `Bearer ${localStorage.getItem(TOKEN) ?? ''}`, ...(body ? { 'content-type': 'application/json' } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      )
      .catch(() => {
        entered = null;
        throw new Error(say('nothing_answers', { command }));
      });
    if (response.status === 401) throw new Error(say('lost_browser', { command }));
    if (!response.ok) throw new Error((await response.json()).error.message);
    return response;
  };
  return { ask, call: async (method, path, body) => (await ask(method, path, body)).json() };
}

/** Draws again what may be in use: the button that has the focus and how far down an output was read stay as they were. */
function redraw(draw) {
  // What is being selected, to copy it, would be lost.
  if (document.getSelection !== undefined && String(document.getSelection()) !== '') return;
  const focused = document.activeElement?.id;
  const read = ['tail', 'message'].map((id) => [id, at(id)?.scrollTop ?? 0]);
  draw();
  if (focused) at(focused)?.focus();
  for (const [id, top] of read) if (top > 0 && at(id)) at(id).scrollTop = top;
}

/** The first time even if nobody looks yet: a page opened behind another has a ticket that is good for a while only. */
async function keepOn(refresh, first = true) {
  if (first || !document.hidden) await refresh();
  setTimeout(() => keepOn(refresh, false), REFRESH_MS);
}

// ---- a page that is open to a network too ----

/** Of this machine alone: no other one gets anywhere with it. */
const isHere = (host) => /^(localhost|127\.[\d.]+|\[::1\])$/.test(host);

/**
 * The calls of a page that is on its own machine and may be open to others. There a browser is let in by a token, as in
 * `local`; from elsewhere by a password, for a cookie that no script reads. The forms are `first`, for the code that sets
 * the password, and `enter`. `silent`: the name of the text that says it does not answer. `more`: what else the first visit says. `drawn`: told whether the first visit is what is shown.
 */
function doorway({ command, silent, refresh, more = () => ({}), drawn = () => undefined }) {
  const here = local(command);
  /** `token` on its machine alone, `password` from elsewhere. */
  let door = null;

  const ask = async (method, path, body) => {
    const response = await fetch(path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) }).catch(() => {
      throw new Error(say('from_before', { silent: say(silent) }));
    });
    const answer = await response.json();
    if (response.status === 401) door = { ...door, in: false };
    if (!response.ok) throw new Error(answer.error.message);
    return answer;
  };

  const draw = () => {
    const shut = door.door === 'password' && !door.in;
    at('first').hidden = !shut || door.set;
    at('enter').hidden = !shut || !door.set;
    at('leave').hidden = door.door !== 'password' || shut;
    if (shut) at('content').hidden = true;
    drawn(shut && !door.set);
  };

  const look = async () => {
    door = await ask('GET', 'door');
    const ticket = location.hash.slice(1);
    if (door.door === 'password' && ticket !== '') {
      // Out of the address bar, and so out of the history and of a screen that is shared.
      history.replaceState(null, '', location.pathname);
      if (!door.in) {
        await ask('POST', 'enter', { ticket }).catch((error) => notice(error.message));
        door = await ask('GET', 'door');
      }
    }
    draw();
  };

  const goIn = async (path, body) => {
    try {
      await ask('POST', path, body);
      notice('');
    } catch (error) {
      return notice(error.message);
    }
    await look();
    await refresh();
  };

  at('first-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    await goIn('first', { code: at('first-code').value, password: at('first-password').value, ...more() });
    if (door.in) at('first-password').value = '';
  });
  at('enter-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    await goIn('enter', { password: at('enter-password').value });
    at('enter-password').value = '';
  });
  at('leave').addEventListener('click', async () => {
    await ask('POST', 'leave', {}).catch((error) => notice(error.message));
    await look();
  });

  return {
    /** False while whoever is here has a password to give first. */
    open: async () => {
      if (door === null) await look();
      return door.door !== 'password' || door.in;
    },
    call: (method, path, body) => (door.door === 'token' ? here.call(method, path, body) : ask(method, path, body)),
    /** Whether it is the page as its own machine sees it. */
    isLocal: () => door !== null && door.door === 'token',
    /** After a call that failed: when this browser is not let in any more, whether there is a password decides what is asked for. */
    failed: async () => {
      if (door !== null && door.in === false) await look().catch(() => undefined);
    },
  };
}

// ---- from one page to another ----

const PLACES = ['queen', 'node', 'worker'];
const AROUND_MS = 30000;
let lookAgain = 0;

/** In the head, the other pages there are on this machine. The way in to each is asked for when it is pressed. */
async function around(here, call) {
  if (Date.now() < lookAgain) return;
  lookAgain = Date.now() + AROUND_MS;
  const { places } = await call('GET', 'places').catch(() => ({ places: [] }));
  const link = ({ name, url }, _index, same) => {
    const element = make('a', '', same.length > 1 ? `${say(`place_${name}`)} ${new URL(url).host}` : say(`place_${name}`));
    element.id = `to ${url}`;
    element.href = url;
    element.addEventListener('click', async (event) => {
      event.preventDefault();
      try {
        const { address } = await call('POST', 'go', { to: name, url });
        const chosen = localStorage.getItem(LANGUAGE);
        location.href = chosen === null ? address : address.replace(/(?=#|$)/, `?language=${chosen}`);
      } catch (error) {
        notice(error.message);
      }
    });
    return element;
  };
  const parts = PLACES.flatMap((name) => (name === here ? [make('b', '', say(`place_${name}`))] : places.filter((one) => one.name === name).map(link)));
  at('places').hidden = places.length === 0;
  at('places').replaceChildren(...parts);
}

// ---- what is drawn and pressed ----

const drawnParts = new Map();

/** Puts them there only when they say something else than before: what is being selected or pressed stays. */
function place(id, parts) {
  const says = parts.map((one) => one.textContent).join('\n');
  if (drawnParts.get(id) === says) return;
  drawnParts.set(id, says);
  const focused = document.activeElement?.id;
  at(id).replaceChildren(...parts);
  if (focused) at(focused)?.focus();
}

const SURE_MS = 6000;
let sure = null;

/** A button for what is not undone with another press: it asks once more in place. `again`: draws what it is in. */
function twice(id, text, question, act, again) {
  const asked = sure !== null && sure.id === id && Date.now() < sure.until;
  return button(id, asked ? 'sure' : '', asked ? question : text, () => {
    if (asked) {
      sure = null;
      return act();
    }
    sure = { id, until: Date.now() + SURE_MS };
    again();
  });
}
