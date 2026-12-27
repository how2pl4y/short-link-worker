import { page, resultMarkup, deleteMarkup, signedOut, unavailable, client } from './ui-shared.js';

const name = '短链生成器';
const mark = 'link';

export function getFrontendHTML({ signedIn = false, canCreate = false, canManage = false } = {}) {
  const content = `<main class="public">
    <section class="intro"><h1>生成短链接</h1><p>把长网址变成易于分享的短链接，按需设置有效期和访问次数。</p></section>
    ${canCreate ? `<section class="card">
      <form id="form">
        <div class="field"><label for="url">原始链接</label>
          <div class="input-row"><input type="text" inputmode="url" id="url" placeholder="https://example.com" autocomplete="url" required><button type="button" class="ghost" id="paste">粘贴</button></div>
        </div>
        <div class="fields">
          <div class="field"><label for="days">有效期</label><select id="days"><option value="1">1 天</option><option value="3">3 天</option><option value="7" selected>7 天</option></select></div>
          <div class="field"><label for="visits">访问上限</label><select id="visits"><option value="1">1 次</option><option value="5">5 次</option><option value="10">10 次</option><option value="50">50 次</option><option value="100" selected>100 次</option></select></div>
        </div>
        <div id="error" class="error" role="alert" hidden></div>
        <button class="primary wide" type="submit" id="submit">生成短链</button>
      </form>
      ${resultMarkup()}
    </section>` : `<section class="card center">
      <h2>${signedIn ? '暂无短链创建权限' : '登录后创建短链'}</h2>
      <p class="notice">${signedIn ? '请联系 1017K 管理员授予短链应用的普通用户或管理员权限组。' : '请使用已获得短链应用授权的 1017K 账号登录。'}</p>
      <div class="actions">${signedIn ? '<a href="/auth/account?section=apps" class="button ghost">查看应用授权</a>' : '<key1017-login-button return-to="/" label="登录 1017K"></key1017-login-button>'}</div>
    </section>`}
    ${canManage ? '<p class="notice">需要自定义短码、永久链接或编辑已有短链？<a href="/admin">进入管理后台</a></p>' : ''}
  </main>`;
  return page({ name, mark, title: '生成短链接', showAdmin: canManage, content,
    script: canCreate ? `(${publicClient})(${client});` : '' });
}
function publicClient(createUI) {
  const { $, post, showError, showResult, date, notify } = createUI();
  const form = $('form'), submit = $('submit'), input = $('url');
  $('paste').onclick = async () => {
    try {
      input.value = (await navigator.clipboard.readText()).trim();
      input.focus();
    } catch {
      input.focus();
      notify('请在输入框中粘贴链接');
    }
  };
  input.addEventListener('input', () => showError($('error')));
  form.onsubmit = async event => {
    event.preventDefault();
    showError($('error'));
    let url = input.value.trim();
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = 'https://' + url;
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) throw new Error();
      url = parsed.href;
    } catch {
      showError($('error'), '请输入有效的网页链接');
      input.focus();
      return;
    }
    submit.disabled = true;
    submit.textContent = '正在生成…';
    try {
      const { ticket } = await post('/api/create-ticket', { url, expireDays: Number($('days').value), maxVisits: Number($('visits').value) }, true);
      const data = await post('/api/create', { url, ticket }, true);
      input.value = url;
      form.hidden = true;
      showResult($('result'), data.shortUrl, '有效至 ' + date(data.expireAt) + ' · 最多访问 ' + data.maxVisits + ' 次', () => {
        $('result').hidden = true;
        form.hidden = false;
        input.value = '';
        input.focus();
      });
    } catch (error) {
      showError($('error'), error.message);
    } finally {
      submit.disabled = false;
      submit.textContent = '生成短链';
    }
  };
}

export function getUnavailableHTML(title, message) {
  return unavailable(name, mark, title, message);
}

export function getSignedOutHTML() {
  return signedOut(name, mark);
}

export function getAdminDashboardHTML(links, baseUrl, permissions, maxLinks) {
  const data = JSON.stringify({ links, baseUrl, permissions, maxLinks }).replace(/</g, '\\u003c');
  const content = `<main>
    <div class="heading-row">
      <section class="intro"><h1>短链管理</h1><p>集中查看、创建和管理分享链接。</p></section>
      <button type="button" class="primary" id="create" ${permissions.includes('links.create') ? '' : 'hidden'}>＋ 新建短链</button>
    </div>
    <div class="toolbar">
      <input class="search" type="search" id="search" aria-label="搜索短链" placeholder="搜索短码或原始链接">
      <div class="actions"><span class="hint" id="count" role="status"></span><button id="refresh" class="ghost" type="button">刷新</button></div>
    </div>
    <div id="listError" class="error" role="alert" hidden></div>
    <section class="card list-card" aria-label="短链列表">
      <div class="list-head" aria-hidden="true"><span>短链 / 原始网址</span><span>访问次数</span><span>有效期</span><span>操作</span></div>
      <div id="list"></div>
    </section>
  </main>
  <dialog id="editor" aria-labelledby="editorTitle">
    <h2 id="editorTitle">新建短链</h2>
    <p id="editorHint">设置分享链接的访问规则。</p>
    <form id="editForm">
      <div class="field"><label for="editUrl">原始链接</label><input type="url" id="editUrl" required placeholder="https://example.com"></div>
      <div class="field"><label for="editCode">短码</label><input id="editCode" placeholder="留空自动生成" maxlength="12" pattern="[a-zA-Z0-9]{1,12}"><span class="hint">1–12 位字母或数字</span></div>
      <label class="check" id="resetExpiryLabel" hidden><input type="checkbox" id="resetExpiry">重新设置有效期</label>
      <div class="fields">
        <div class="field"><label for="editDays">有效天数</label><input type="number" id="editDays" min="0" required><span class="hint">0 为永久，从保存时起计时</span></div>
        <div class="field"><label for="editVisits">访问上限</label><input type="number" id="editVisits" min="0" required><span class="hint">0 为不限次数</span></div>
      </div>
      <div class="error" role="alert" id="editError" hidden></div>
      <div class="actions"><button type="button" class="ghost" id="cancel">取消</button><button type="submit" class="primary" id="save">保存</button></div>
    </form>
    ${resultMarkup('adminResult')}
  </dialog>
  ${deleteMarkup()}
  <script type="application/json" id="initial">${data}</script>`;
  return page({ name, mark, title: '短链管理', admin: true, content, script: `(${adminClient})(${client});` });
}

function adminClient(createUI) {
  const ui = createUI();
  const { $, request, post, showError, notify, date, showResult, copy, element, button, metric, deleteDialog } = ui;
  const { links: initial, baseUrl, permissions, maxLinks } = JSON.parse($('initial').textContent);
  let links = initial;
  const editor = $('editor'), form = $('editForm'), save = $('save');
  let editing = null;

  function render() {
    const query = $('search').value.trim().toLowerCase();
    const filtered = links.filter(item => (item.code + ' ' + item.url).toLowerCase().includes(query));
    const list = $('list');
    $('count').textContent = (query ? '找到 ' + filtered.length + ' 条 · ' : '') + links.length + ' / ' + maxLinks + ' 条';
    list.replaceChildren();
    if (!filtered.length) {
      const empty = element('div', 'empty');
      empty.append(element('strong', '', query ? '没有匹配的短链' : '暂无短链'), element('span', '', query ? '试试其他搜索关键词' : '新建一条短链即可开始分享'));
      list.append(empty);
      return;
    }
    for (const item of filtered) {
      const url = baseUrl + '/' + item.code;
      const used = item.visits || 0;
      const expired = !!item.expireAt && item.expireAt <= Date.now();
      const exhausted = item.maxVisits > 0 && used >= item.maxVisits;
      const record = element('article', 'record');
      const identity = element('div');
      const link = element('a', 'record-link', url);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.title = '打开短链将计入访问次数';
      identity.append(link, element('div', 'meta', item.url));
      const visit = metric('访问次数', used + ' / ' + (item.maxVisits || '不限'));
      const validity = metric('有效期', date(item.expireAt));
      validity.append(element('div', 'status' + (expired || exhausted ? ' invalid' : ''), expired ? '已过期' : exhausted ? '次数用尽' : '有效'));
      const actions = element('div', 'actions');
      actions.append(button('复制', 'secondary', () => copy(url)));
      if (permissions.includes('links.update')) actions.append(button('编辑', 'ghost', () => openEditor(item)));
      if (permissions.includes('links.delete')) actions.append(button('删除', 'danger', () => {
        deleteDialog('删除短链 ' + item.code + ' 后，已分享的链接将无法访问。', async () => {
          await post('/admin/api/delete', { code: item.code }, true);
          links = links.filter(link => link.code !== item.code);
          render();
          await refresh();
        });
      }));
      record.append(identity, visit, validity, actions);
      list.append(record);
    }
  }
  let refreshVersion = 0;
  async function refresh() {
    const version = ++refreshVersion;
    const refreshButton = $('refresh');
    refreshButton.disabled = true;
    showError($('listError'));
    try {
      const data = await request('/admin/api/list');
      if (version !== refreshVersion) return;
      links = data.links;
      render();
    } catch (error) {
      if (version !== refreshVersion) return;
      showError($('listError'), error.message);
    } finally {
      if (version === refreshVersion) refreshButton.disabled = false;
    }
  }
  function openEditor(item = null) {
    editing = item;
    const initialDays = item?.expireAt ? Math.max(1, Math.ceil((item.expireAt - Date.now()) / 86400000)) : item ? 0 : 7;
    $('editorTitle').textContent = item ? '编辑短链' : '新建短链';
    $('editorHint').textContent = item ? '当前有效期：' + date(item.expireAt) : '设置分享链接的访问规则。';
    $('editUrl').value = item?.url || '';
    $('editCode').value = item?.code || '';
    $('editCode').disabled = !!item;
    $('editDays').value = initialDays;
    $('resetExpiryLabel').hidden = !item;
    $('resetExpiry').checked = !item;
    $('editDays').disabled = !!item;
    $('editVisits').value = item ? item.maxVisits || 0 : 100;
    showError($('editError'));
    $('adminResult').hidden = true;
    form.hidden = false;
    save.textContent = item ? '保存修改' : '生成短链';
    if (!editor.open) editor.showModal();
    $('editUrl').focus();
  }
  form.onsubmit = async event => {
    event.preventDefault();
    showError($('editError'));
    save.disabled = $('cancel').disabled = true;
    save.textContent = '保存中…';
    const expireDays = Number($('editDays').value);
    const maxVisits = Number($('editVisits').value);
    const body = { url: $('editUrl').value.trim(), code: $('editCode').value.trim() || undefined, expireDays, maxVisits };
    if (editing && !$('resetExpiry').checked) body.keepExpiry = true;
    try {
      const data = await post(editing ? '/admin/api/update' : '/admin/api/create', body, true);
      if (editing) {
        editor.close();
        notify('修改已保存');
      } else {
        form.hidden = true;
        $('editorTitle').textContent = '创建成功';
        $('editorHint').textContent = '复制链接即可分享。';
        showResult($('adminResult'), data.shortUrl, '可在短链列表中继续管理。', () => openEditor());
        const done = button('完成', 'primary', () => editor.close());
        const actions = $('adminResult').querySelector('.actions');
        actions.querySelector('[data-done]')?.remove();
        done.dataset.done = '';
        actions.append(done);
      }
      await refresh();
    } catch (error) {
      showError($('editError'), error.message);
    } finally {
      save.disabled = $('cancel').disabled = false;
      save.textContent = editing ? '保存修改' : '生成短链';
    }
  };
  editor.oncancel = event => { if (save.disabled) event.preventDefault(); };
  $('resetExpiry').onchange = () => { $('editDays').disabled = !$('resetExpiry').checked; };
  $('cancel').onclick = () => editor.close();
  $('create').onclick = () => openEditor();
  $('search').oninput = render;
  $('refresh').onclick = refresh;
  render();
}

