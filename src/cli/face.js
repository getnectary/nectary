// Everything shown is written as text. Others choose much of it: none of it is ever read as HTML.
const REFRESH_MS = 3000;
const TOKEN = 'nectary-token';
const MARKS = { run: '●', wait: '◌', good: '✓', bad: '✕', off: '·' };
const MARK_OF = { queued: 'wait', leased: 'wait', running: 'run', done: 'good', failed: 'bad', lost: 'bad', expired: 'bad', cancelled: 'off', closed: 'off' };
const at = (id) => document.getElementById(id);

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
const stated = (state) => marked(MARK_OF[state] ?? 'off', state);

function took(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

function bytes(count) {
  if (count < 1024) return `${count} B`;
  if (count < 1024 ** 2) return `${Math.ceil(count / 1024)} KB`;
  if (count < 1024 ** 3) return `${(count / 1024 ** 2).toFixed(1)} MB`;
  return `${(count / 1024 ** 3).toFixed(1)} GB`;
}

/** A line to paste in a terminal, with a button that copies it. */
function toCopy(id, line) {
  const code = make('code', '', line);
  code.id = id;
  const copy = button(`copy ${id}`, '', 'Copy', async () => {
    try {
      await navigator.clipboard.writeText(line);
      copy.textContent = 'Copied';
    } catch {
      copy.textContent = 'Select it';
    }
  });
  return make('div', 'copy', code, copy);
}

/**
 * The calls of a page of this machine. A browser is let in by the address that `command` opens: what comes
 * after its # is good once, for a token kept here, so that from then on the bare address is enough.
 */
function local(command) {
  const lost = `This browser is not let in yet, or not any more. On this machine run: ${command}`;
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
        throw new Error(`Nothing answers here now. What is shown is from before. To start it again, on this machine run: ${command}`);
      });
    if (response.status === 401) throw new Error(lost);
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
 * the password, and `enter`. `more`: what else the first visit says. `drawn`: told whether the first visit is what is shown.
 */
function doorway({ command, silent, refresh, more = () => ({}), drawn = () => undefined }) {
  const here = local(command);
  /** `token` on its machine alone, `password` from elsewhere. */
  let door = null;

  const ask = async (method, path, body) => {
    const response = await fetch(path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) }).catch(() => {
      throw new Error(`${silent} What is shown is from before.`);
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

const PLACES = { queen: 'Jobs', node: 'Node', donor: 'Lending' };
const AROUND_MS = 30000;
let lookAgain = 0;

/** In the head, the other pages there are on this machine. The way in to each is asked for when it is pressed. */
async function around(here, call) {
  if (Date.now() < lookAgain) return;
  lookAgain = Date.now() + AROUND_MS;
  const { places } = await call('GET', 'places').catch(() => ({ places: [] }));
  const link = ({ name, url }, _index, same) => {
    const element = make('a', '', same.length > 1 ? `${PLACES[name]} ${new URL(url).host}` : PLACES[name]);
    element.id = `to ${url}`;
    element.href = url;
    element.addEventListener('click', async (event) => {
      event.preventDefault();
      try {
        location.href = (await call('POST', 'go', { to: name, url })).address;
      } catch (error) {
        notice(error.message);
      }
    });
    return element;
  };
  const parts = Object.keys(PLACES).flatMap((name) => (name === here ? [make('b', '', PLACES[name])] : places.filter((one) => one.name === name).map(link)));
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
