import { createTransport, createDemoTransport } from './transport.js';
import { SESSION_STORAGE_KEY, validSession, readSession, saveSession, clearSession } from './session.js';
import { readSnapshot, saveSnapshot, clearSnapshot, displayState } from './startup-snapshot.js';
import { APP_VERSION, initUpdates } from './update.js?v=0.1.27';

const D = globalThis.HouseholdDomain;
const CATEGORIES = D.CATEGORIES.filter(category=>category!=='固定費');
const OUTFLOW_CATEGORIES = D.OUTFLOW_CATEGORIES;
const expenseCategory = expense=>expense.fixed?'固定費':expense.category;
const PAYMENTS = {cash:'現金',bank:'銀行',card:'カード'};
const main = document.querySelector('#main');
const yen = value => '¥' + Number(value || 0).toLocaleString('ja-JP');
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const today = () => new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const monthLabel = value => `${Number(value.slice(0,4))}年${Number(value.slice(5,7))}月`;
const savedTimeFormat = new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
const savedTime = value => value ? savedTimeFormat.format(new Date(value)) : '未確認';
let month = today().slice(0,7), page = 'register', tab = 'receipt', state = null, transport = null, config = null;
let busy = false, loginLoading = false, pendingCommand = null, pendingSuccess = null, editing = null, settingEdit = null, loginPreparation = null, googleClient = null;
let transferPreset = null, imagePreview = null, imageRequest = 0, authEpoch = 0, sessionRole = 'editor';
let receiptUploads = [];
let restoreRetry = false, connectionRetry = false;
let dataPhase = 'loading', activeSession = null, activeSessionStored = false, sessionTimer = null, loginExpectedSession = null;
const dirtyForms = new WeakSet();
const staleDraftForms = new WeakSet();
const syncNotice = document.createElement('div');
syncNotice.id='data-sync';syncNotice.className='data-sync';syncNotice.setAttribute('role','status');syncNotice.setAttribute('aria-live','polite');syncNotice.hidden=true;
main.before(syncNotice);
const authFailure = error => ['AUTH_REQUIRED','AUTH_FORBIDDEN','UNAUTHENTICATED','UNAUTHORIZED'].includes(error.code);
const storedIdentity = loginConfig => readSession(loginConfig)?.session || null;
const ownsSession = (value=activeSession, loginConfig=config) => {
  const current=loginConfig?storedIdentity(loginConfig):null;
  return validSession(value) && (activeSessionStored?current===value.session:!current||current===value.session);
};
const writable = () => !!state && dataPhase==='ready' && sessionRole==='editor' && (transport?.isDemo || ownsSession());
function rememberSession(value, stored=activeSessionStored) {
  activeSession=value;activeSessionStored=!!value&&stored;clearTimeout(sessionTimer);
  if(value)sessionTimer=setTimeout(()=>{if(activeSessionStored&&storedIdentity(config)!==value.session){void followStoredSession();return;}if(validSession(value)){rememberSession(value);return;}void expireSession('ログインの有効期限が切れました。Googleでログインし直してください。');},Math.max(0,Math.min(value.expiresAt-Date.now(),2147483647)));
}
function acceptSessionResult(epoch, value=activeSession, loginConfig=config) {
  if(epoch!==authEpoch)return false;
  if(value&&!ownsSession(value,loginConfig)){void followStoredSession();return false;}
  return true;
}
function retainSnapshot() {
  if(!transport?.isDemo && state && dataPhase==='ready' && config && activeSession)void saveSnapshot(config,activeSession,state,sessionRole);
}
function updateSyncNotice() {
  syncNotice.dataset.status=dataPhase==='ready'?'fresh':dataPhase;
  syncNotice.hidden=!state || transport?.isDemo || dataPhase==='ready';
  syncNotice.innerHTML=dataPhase==='error'?'<span>最新情報を確認できませんでした。保存した情報を閲覧中です。</span><button id="snapshot-retry" type="button" class="quiet small">再試行</button>':'<span>最新情報を確認中 · 保存した情報を表示しています</span>';
}
function updateReceiptReviewNotice() {
  const info=document.querySelector('#receipt-review-info');if(!info)return;
  const count=list('receipts').filter(receipt=>receipt.status==='needsReview').length;
  info.hidden=!state||count===0;
  if(info.hidden)return;
  document.querySelector('#receipt-review-text').textContent=`${dataPhase==='ready'?'':'前回の情報では、'}確認待ちのレシート：${count}件`;
  const opener=document.querySelector('#receipt-review-open');
  opener.hidden=sessionRole==='viewer';opener.disabled=busy||!!pendingCommand;
}
function refreshEditModels(latest) {
  // Models can outlive their form when navigating to another page/tab. Keep
  // future renders tied to the latest ledger, never a dormant snapshot copy.
  if(editing){const current=latest.expenses.find(row=>row.id===editing.id&&!row.deleted);editing=current?{...current}:null;}
  if(settingEdit){const current=latest.settings.find(row=>row.id===settingEdit.id);settingEdit=current?{...current}:null;}
}
function protectChangedDrafts(previous, latest) {
  let changed=false;
  for(const form of document.querySelectorAll('form')){
    const monthlyTable=form.id==='income-form'?'incomes':form.id==='bill-form'?'bills':null;
    const reference=monthlyTable?[monthlyTable,form.dataset.targetMonth]:form.id==='expense-form'&&editing?.id?['expenses',editing.id]:form.id==='setting-form'&&settingEdit?.id?['settings',settingEdit.id]:form.dataset.planId?['plans',form.dataset.planId]:form.dataset.receiptId?['receipts',form.dataset.receiptId]:null;
    if(reference&&(dirtyForms.has(form)||form.contains(document.activeElement))){
      const [table,id]=reference;
      const matches=row=>monthlyTable?row.month===id:row.id===id;
      if(JSON.stringify(previous[table].find(matches))!==JSON.stringify(latest[table].find(matches))){staleDraftForms.add(form);changed=true;}
    }
  }
  // Preserve/guard the original dirty DOM above, then update every model even
  // when its form is offscreen. A later ordinary render is a fresh edit.
  refreshEditModels(latest);
  return changed;
}
const materialized = new Set();
const list = key => (state?.[key] || []).filter(item => !['expenses','receipts'].includes(key) || !item.deleted);
const canReanalyseReceipt = receipt => sessionRole==='editor' && !receipt.deleted && ['pending','needsReview'].includes(receipt.status) && !receipt.expenseIds.length;
const canDeleteReceipt = receipt => sessionRole==='editor' && !receipt.deleted && ['pending','needsReview','failed'].includes(receipt.status) && !receipt.expenseIds.length;
const withdrawalRemaining = expense => expense.amount - list('transfers').filter(t=>t.kind==='withdrawal'&&t.expenseId===expense.id).reduce((sum,t)=>sum+t.amount,0);
const savings = () => list('settings').filter(item => item.kind === 'saving');
const fixedPlansForMonth = value => list('plans').filter(plan=>plan.month===value&&plan.kind==='fixed'&&(!plan.bankAutoHandled||plan.id===editing?.planId));
const options = (values, selected, label = value => value) => values.map(value => `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(label(value))}</option>`).join('');
const settingOptions = (items, selected = '', empty = '指定しない') => `<option value="">${empty}</option>` + items.map(item => `<option value="${esc(item.id)}"${item.id === selected ? ' selected' : ''}>${esc(item.name)}</option>`).join('');
const field = (name,label,value,type='text',extra='') => `<label>${label}<input name="${name}" type="${type}" value="${esc(value)}" ${extra}></label>`;
const moneyField = (name,label,value,extra='required') => field(name,label,value,'number',`min="0" step="1" inputmode="numeric" ${extra}`);
const paymentField = (value='cash') => `<label>支払方法<select name="paymentMethod">${options(Object.keys(PAYMENTS),value,key=>PAYMENTS[key])}</select></label>`;
const categoryField = (value='食費',fixed=false) => `<label id="expense-category">分類${fixed?'<input name="category" value="固定費" readonly>':`<select name="category">${options(CATEGORIES,value)}</select>`}</label>`;
function message(text, error = false) { const el = document.querySelector(error ? '#error' : '#message'); el.textContent = text; el.hidden = !text; if(error){const notice=document.querySelector('#receipt-reanalysis-error');if(notice){notice.textContent=text;notice.hidden=!text;}} }
function clearMessages() { message(''); message('',true); }
function sessionSaveNotice(result) {
  if(result.saved)return;
  const reasons={token:'ログイン情報の形式',number:'有効期限の形式',late:'有効期限切れ',too_far:'有効期限の上限',storage:'ブラウザの保存制限','storage-not-retained':'ブラウザの保存設定'};
  message(`ログイン状態を保存できませんでした（${reasons[result.reason]||'保存の確認'}）。再読み込み時はログインが必要です。`,true);
}
function dateLabel(date) { return `${date.slice(5,7)}/${date.slice(8,10)}`; }
function heading(title,caption) { return `<div class="page-head"><h1>${title}</h1><label class="month-field">表示する月<input id="month" type="month" value="${month}" required></label></div><p class="muted page-caption">${caption}</p>`; }
function button(action,label,id='',cls='quiet small') { return `<button type="button" class="${cls}" data-action="${action}" data-id="${esc(id)}">${label}</button>`; }
function formStart(id) { return `<form id="${id}"${['income-form','bill-form'].includes(id)?` data-target-month="${esc(month)}"`:''}><div class="form-grid">`; }
function formEnd(label='保存する',cancel='') { return `</div><div class="form-actions"><button type="submit">${label}</button>${cancel ? button(cancel,'キャンセル') : ''}</div></form>`; }

function renderAuth() {
  closeReceiptReanalysis(true);closeDetail();
  updateSyncNotice();
  updateReceiptReviewNotice();
  const retry = restoreRetry || connectionRetry;
  document.querySelector('#navigation').hidden = true;
  document.querySelector('#logout').hidden = !loginLoading && !retry;
  main.setAttribute('aria-busy',String(loginLoading));
  if(loginLoading){
    main.innerHTML='<section class="panel auth-panel"><h1>読み込み中</h1><p class="muted" role="status">家計簿を読み込んでいます…</p></section>';
    return;
  }
  const connectionDetails = connectionRetry ? transport?.connectionDetails?.() : null;
  const diagnostics = connectionDetails ? `<details class="connection-details"><summary>接続の詳細</summary><p class="hint">アプリ ${APP_VERSION}<br>読込イベント：${esc(connectionDetails.frameLoad)}<br>Googleの内部画面：${esc(connectionDetails.nestedFrame)}<br>接続準備：${esc(connectionDetails.ready)}</p></details>` : '';
  main.innerHTML = `<section class="panel auth-panel"><h1>${retry?'再接続':'ログイン'}</h1><p class="muted">${connectionRetry?'家計簿との接続を準備できませんでした。接続を再試行してください。':restoreRetry?'ログイン情報は保持しています。通信を確認して再試行できます。':'Googleアカウントでログインしてください。'}</p>${retry?`<button id="restore-retry">${connectionRetry?'接続を再試行':'読み込みを再試行'}</button>`:''}${config ? `<button id="google-login" ${!googleClient || connectionRetry ? 'disabled' : ''}>${googleClient ? 'Googleでログイン' : 'ログインを準備しています…'}</button>` : `<p class="notice">Google連携の準備が必要です。接続設定後にログインできます。</p>`}${diagnostics}<div class="separator"><button id="demo-login" class="quiet">サンプルで試す</button><p class="hint">サンプルの入力は保存されず、終了すると消えます。</p></div></section>`;
}

function summary() {
  if (D?.summarize) return D.summarize(state,month);
  throw new Error('集計機能を読み込めませんでした。ページを再読み込みしてください。');
}
function savingsDepositDate() {
  const date=today();return month===date.slice(0,7)?date:`${month}-01`;
}
async function depositSavings(item,amount,date) {
  const name=item.name;
  await mutate('saveTransfer',{id:crypto.randomUUID(),settingId:item.settingId,kind:'deposit',date,month:date.slice(0,7),amount,expenseId:'',memo:''},()=>{render();return `${name}に${yen(amount)}を入金しました（${date}）。`;});
}
function plannedDepositRow(item) {
  const currentMonth=month===today().slice(0,7), saved=item.planned>0&&item.deposited>=item.planned;
  return `<div class="account-line saving-plan"><span>今月の積立予定</span><div class="saving-plan-actions"><strong>${yen(item.planned)}</strong><button type="button" class="quiet small" data-action="planned-deposit" data-id="${esc(item.settingId)}"${item.depositSkipped||item.planned<=0||saved?' disabled':''}>${saved?'入金済み':'この金額で入金'}</button></div></div>${!currentMonth?`<p class="hint">この月への入金は${esc(month)}-01付で記録します。</p>`:''}<div class="saving-custom-actions"><button type="button" class="quiet small" data-action="custom-deposit" data-id="${esc(item.settingId)}" aria-expanded="false"${item.depositSkipped?' disabled':''}>金額を変更して入金</button><button type="button" class="quiet small" data-action="toggle-deposit-skip" data-id="${esc(item.settingId)}"${item.deposited>0?' disabled title="この月には入金実績があります"':''}>${item.depositSkipped?'入金無しを取り消す':'今月入金無し'}</button></div>${item.depositSkipped?'<p class="hint">この月は入金しないと記録しています。</p>':''}<form class="custom-deposit-form inline-edit" data-setting-id="${esc(item.settingId)}" hidden><p class="hint">入金実績を1件追加します。毎月の予定額は変わりません。</p>${field('amount','入金額（円）',item.planned||'','number','min="1" max="9007199254740991" step="1" inputmode="numeric" required')}<input type="hidden" name="date"><p class="hint">入金日：<span data-deposit-date></span></p><div class="form-actions"><button type="submit">入金する</button>${button('cancel-custom-deposit','キャンセル')}</div></form>`;
}
function renderSavingsItem(item) {
  const paid=item.deposited>0;
  return `<details class="saving-row saving-item"><summary class="saving-item-summary"><div class="saving-item-label"><h3>${esc(item.name)}</h3>${item.depositSkipped?'<span class="pill saving-item-skipped">入金なし</span>':paid?'<span class="pill saving-item-paid">入金済</span>':''}</div><strong class="number saving-item-balance">${yen(item.balance)}</strong></summary><div class="saving-item-body">${plannedDepositRow(item)}<div class="account-line"><span>今月の積立入金</span><strong>${yen(item.deposited)}</strong></div><div class="account-line"><span>今月の取り崩し</span><strong>${yen(item.withdrawn)}</strong></div><p class="hint">積立残金${item.targetAmount?' ／ 目標 '+yen(item.targetAmount):''}</p></div></details>`;
}
function renderHome() {
  const s = summary();
  const bankTotal = list('expenses').filter(expense=>expense.accountingMonth===month&&expense.paymentMethod==='bank').reduce((total,expense)=>total+expense.amount,0);
  const withdrawableAmount = s.confirmedAmount == null ? null : BigInt(s.income) - BigInt(s.confirmedAmount) - BigInt(bankTotal);
  const categoryAmounts = s.outflowCategories;
  const openCategories = new Set(Array.from(document.querySelectorAll('#outflow-breakdown details[open]')).map(el=>el.dataset.category));
  const categoryRows = OUTFLOW_CATEGORIES.map(category=>{
    const items=s.outflowItems.filter(item=>item.category===category).sort((a,b)=>b.date.localeCompare(a.date));
    const details=items.length?items.map(item=>`<div class="outflow-entry"><div><span class="outflow-entry-name">${esc(item.description)}</span><span class="muted">${esc(dateLabel(item.date))} · ${item.kind==='deposit'?'積立入金':'購入・支払'}${item.savingsCovered?' ／ 購入 '+yen(item.purchaseAmount)+' のうち給与分':''}</span></div><strong class="number">${yen(item.amount)}</strong></div>`).join(''):'<p class="hint">この分類の出費はありません。</p>';
    return `<details class="outflow-category" data-category="${esc(category)}"${openCategories.has(category)?' open':''}><summary class="category outflow-category-summary"><span>${esc(category)}</span><meter class="bar" min="0" max="${s.salaryOutflow || 1}" value="${categoryAmounts[category]}" aria-label="${esc(category)}の割合"></meter><strong>${yen(categoryAmounts[category])}</strong></summary><div class="outflow-category-items">${details}</div></details>`;
  }).join('');
  const fundedPurchases = s.pendingFunding.map(e=>({...e,id:e.expenseId,amount:e.pending}));
  const savingsBalance = s.savings.reduce((total,item)=>total+item.balance,0);
  return heading(monthLabel(month),'給与・支出・積立の集計') + `<section class="panel ledger"><div class="ledger-main"><div class="ledger-title"><span>今月の残り</span>${button('toggle-income','給与を入力')}</div><div class="big-money ${s.monthlyRemaining<0?'negative':''}">${yen(s.monthlyRemaining)}</div><div class="account-line"><span>給与</span><strong>${yen(s.income)}</strong></div><div class="account-line"><span>給与からの購入・支払い</span><strong>− ${yen(s.salaryExpenses)}</strong></div><div class="account-line"><span>積立への入金</span><strong>− ${yen(s.savingsDeposited)}</strong></div><div id="income-edit" class="inline-edit" hidden>${formStart('income-form')}${moneyField('amount','この月の給与',s.income)}${formEnd('給与を保存')}</div>${s.savingsPending?`<p class="notice">積立で賄う購入の取り崩しが ${yen(s.savingsPending)} 未登録です。記録するまで給与からの購入・支払いに含まれます。</p>`:``}</div><div class="ledger-side"><h2>積立</h2><div class="account-line"><span>今月の積立予定</span><strong>${yen(s.savingsPlanned)}</strong></div><div class="account-line"><span>今月の積立入金</span><strong>${yen(s.savingsDeposited)}</strong></div><div class="account-line"><span>今月の取り崩し</span><strong>${yen(s.savingsWithdrawn)}</strong></div><div class="account-line emphasis"><span>積立残金</span><strong>${yen(savingsBalance)}</strong></div></div></section><div class="cols home-finance-columns"><section class="panel" id="outflow-breakdown"><h2>今月の出費の内訳</h2><p class="hint">給与からの購入・支払いと、積立への入金の内訳です。積立で賄った購入分は含みません。</p>${categoryRows}<div class="account-line emphasis"><span>合計</span><strong data-outflow-total>${yen(s.salaryOutflow)}</strong></div>${!s.salaryOutflow?'<p class="hint">この月の出費はありません。</p>':''}</section><div class="home-finance-side"><section class="panel" id="card-reconciliation"><h2>カードの照合</h2><div class="account-line"><span>購入明細の合計</span><strong>${yen(s.cardTotal)}</strong></div><div class="account-line"><span>確定請求額</span><strong>${s.confirmedAmount == null ? '未入力' : yen(s.confirmedAmount)}</strong></div><div class="account-line"><span>差額（請求 − 明細）</span><strong>${s.billDifference == null ? '—' : yen(s.billDifference)}</strong></div><p class="hint">通常のカード購入は27日締め・翌月28日請求。固定費は当月分を含みます。確定請求額は照合用で、支出に加算しません。</p>${formStart('bill-form')}${moneyField('confirmedAmount','確定請求額',s.confirmedAmount ?? '')}<label class="full">メモ<input name="memo" maxlength="300" value="${esc(list('bills').find(b=>b.month===month)?.memo||'')}"></label>${formEnd('請求額を保存')}</section><section class="panel withdrawable-panel" id="withdrawable"><h2>引出可能額</h2><div class="withdrawable-value ${withdrawableAmount<0?'negative':''}" data-withdrawable-amount>${withdrawableAmount == null ? 'カード未確定' : '¥'+withdrawableAmount.toLocaleString('ja-JP')}</div><div class="account-line"><span>給与</span><strong>${yen(s.income)}</strong></div><div class="account-line"><span>カードの確定請求額</span><strong>${s.confirmedAmount == null ? '未入力' : '− '+yen(s.confirmedAmount)}</strong></div><div class="account-line"><span>銀行払いの合計</span><strong data-bank-total>− ${yen(bankTotal)}</strong></div></section></div></div><section class="panel section-space"><div class="row-head"><h2>積立残高</h2>${button('go-transfer','入金・取り崩し')}</div>${s.savings.length?s.savings.map(renderSavingsItem).join(''):'<div class="empty"><strong>積立はありません。</strong>「毎月の設定」で、積立の名前と金額を決められます。</div>'}${fundedPurchases.length ? `<div class="notice">積立で賄う購入の取り崩しを記録できます。カードは請求月に、支払い確認後に記録してください。</div>${fundedPurchases.map(e=>`<div class="saving-row"><div class="row-head"><span>${esc(e.description||e.category)} · ${yen(e.amount)}</span>${button('funded-withdraw',e.paymentMethod==='card'?'支払い確認・取り崩し':'取り崩しを記録',e.id)}</div></div>`).join('')}`:''}</section>`;
}

function expenseForm() {
  const e = editing ? {...editing,useDate:editing.fixed?editing.accountingMonth+'-01':editing.useDate} : {useDate:today(),amount:'',paymentMethod:'cash',category:'食費',accountingMonth:today().slice(0,7)};
  const fixedPlans=fixedPlansForMonth(e.accountingMonth);
  const fixedChoice=`<label class="full check-label"><input type="checkbox" name="fixed" ${e.fixed?'checked':''}>固定費として記録する</label>`;
  const actions=`<div class="form-actions"><button type="submit">${editing?'変更を保存':'支出を保存'}</button>${editing?button('cancel-expense','キャンセル'):''}</div>`;
  return `<section class="panel scroll-anchor" id="expense-panel">
    ${editing?'<h2>支出を編集</h2>':''}
    <form id="expense-form" aria-label="支出の登録"><div class="form-grid">
      ${field('useDate','使った日',e.useDate,'date','required')}${moneyField('amount','金額（円）',e.amount,'required min="1"')}
      ${categoryField(e.category,!!e.fixed)}${paymentField(e.paymentMethod)}
      <label class="full">内容<input name="description" value="${esc(e.description)}" maxlength="200" placeholder="スーパー、ランチなど"></label>
    </div>
    <p class="hint accounting-note">計上月：<output id="accounting-label">${esc(monthLabel(e.accountingMonth))}</output></p>
    ${editing?'':actions}
    <details class="expense-options" ${editing?'open':''}>
      <summary>固定費・積立・メモ・計上月の変更</summary>
      <div class="form-grid">
        <label>計上月<input name="accountingMonth" type="month" value="${esc(e.accountingMonth)}" required></label>
        <label>固定費の実績<select name="planId">${settingOptions(fixedPlans,e.planId,'予定を選ばない')}</select></label>
        ${fixedChoice}
        <label class="full">どの積立で賄う？<select name="fundingSettingId">${settingOptions(savings(),e.fundingSettingId)}</select><span class="hint">指定だけでは取り崩しません。カードは請求月に、支払い確認後の取り崩しを記録します。</span></label>
        ${field('quantity','数量（任意）',e.quantity??'','number','min="1" step="1" inputmode="numeric"')}<p class="hint">金額は数量分の合計です。数量が不明なら空欄にします。</p><label class="full">メモ<textarea name="memo" maxlength="500">${esc(e.memo)}</textarea></label>
      </div>
    </details>
    ${editing?actions:''}
    </form><p class="hint">固定費は支払方法に関係なく、その月の1日付・当月計上です。通常のカード購入は27日締め・翌月28日請求です。</p>
    </section>`;
}
function transferForm() {
  const p=transferPreset||{};
  const eligible=list('expenses').filter(e=>e.accountingMonth===month && withdrawalRemaining(e)>0);
  return `<section class="panel"><h2>積立の入金・取り崩し</h2>${!savings().length?'<p class="notice">「毎月の設定」で積立を追加してください。</p>':''}${formStart('transfer-form')}<label>積立<select name="settingId" required>${settingOptions(savings(),p.settingId,'積立を選ぶ')}</select></label><div class="full" id="transfer-balance" aria-live="polite"><div class="account-line"><span>積立の残金</span><strong id="transfer-current-balance">積立を選んでください</strong></div><div class="account-line"><span>今回の移動後の残金</span><strong id="transfer-after-balance">—</strong></div></div><label>記録の種類<select name="kind">${options(['deposit','withdrawal'],p.kind||'deposit',k=>k==='deposit'?'入金':'取り崩し')}</select></label>${field('date','実際に移動した日',p.date||today(),'date',`required max="${today()}"`)}${moneyField('amount','金額（円）',p.amount||'','required min="1"')}<label class="full">取り崩しに対応する支出<select name="expenseId"><option value="">購入と関連付けない</option>${eligible.map(e=>`<option value="${esc(e.id)}"${e.id===p.expenseId?' selected':''}>${dateLabel(e.useDate)} ${esc(e.description||e.category)} · ${yen(withdrawalRemaining(e))}（${PAYMENTS[e.paymentMethod]}・取り崩し残額）</option>`).join('')}</select><span class="hint">カードは表示中の請求月の購入を選び、支払い確認後に記録します。</span></label><label class="full">メモ<textarea name="memo" maxlength="500">${esc(p.memo)}</textarea></label>${formEnd('実際の移動を保存')}<p class="hint">取り崩しは資金の移動です。購入の支出をもう一度加算しません。未来の日付は登録できません。</p></section>`;
}
function updateTransferBalance() {
  const form=document.querySelector('#transfer-form');
  if(!form)return;
  const item=savings().find(item=>item.id===form.elements.settingId.value);
  const current=document.querySelector('#transfer-current-balance'),after=document.querySelector('#transfer-after-balance');
  if(!item){current.textContent='積立を選んでください';after.textContent='—';after.classList.remove('negative');return;}
  const balance=D.balance(state,item.id),amount=Number(form.elements.amount.value||0);
  current.textContent=yen(balance);
  const projected=balance+(form.elements.kind.value==='withdrawal'?-amount:amount);
  after.textContent=Number.isSafeInteger(projected)?yen(projected):'金額を確認してください';
  after.classList.toggle('negative',projected<0);
}
function receiptForm() {
  const savedOpen=document.querySelector('#saved-receipts')?.open;
  return `<section class="panel"><h2>レシート画像を保存</h2><p class="muted">レシートに印字された購入日が読める写真を選んでください。</p><form id="receipt-form"><div class="receipt-pickers">${button('receipt-camera','カメラで撮る','','quiet')}${button('receipt-files','写真を選ぶ','','quiet')}<input id="receipt-camera" name="camera" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" hidden><input id="receipt-files" name="image" type="file" accept="image/jpeg,image/png,image/webp" multiple hidden></div><p class="hint">撮影を繰り返して追加できます。保存済みの写真は複数選べます。1枚8MBまで。</p><div id="receipt-upload-progress">${receiptUploadProgress()}</div><div class="form-actions receipt-actions"><button type="submit">画像を保存</button>${button('receipt-retry','失敗した写真を再送','','quiet')}${button('receipt-clear','選択をクリア','','quiet')}</div></form></section><details id="saved-receipts" class="panel saved-receipts"${savedOpen?' open':''}><summary>保存したレシート</summary><div id="saved-receipts-content"><p class="hint">購入日はレシートで確認できた日付です。保存日時とは別に表示します。</p>${renderReceipts()}</div></details>`;
}
function receiptUploadProgress() {
  if(!receiptUploads.length)return '<p class="hint">写真を選ぶか、カメラで撮影してください。</p>';
  const finished=receiptUploads.filter(item=>['saved','failed'].includes(item.status)).length;
  const selected=receiptUploads.filter(item=>item.status==='selected').length;
  const failed=receiptUploads.filter(item=>item.status==='failed').length;
  const summary=busy?`${finished} / ${receiptUploads.length}枚の処理が完了`:[selected?`${selected}枚選択`:'',failed?`${failed}枚は再送待ち`:''].filter(Boolean).join('・');
  const labels={selected:'送信待ち',preparing:'写真を確認中',sending:'送信中',saved:'保存済み',failed:'保存できませんでした'};
  return `<p class="upload-summary" role="status">${summary}</p>${busy?`<progress class="upload-progress" max="${receiptUploads.length}" value="${finished}" aria-label="写真の処理状況"></progress>`:''}<ul class="upload-list">${receiptUploads.map(item=>`<li><div><span>${esc(item.name)}</span><strong>${labels[item.status]}</strong></div>${item.error?`<p class="negative">${esc(item.error)}</p>`:''}</li>`).join('')}</ul>`;
}
function updateReceiptUploads() {
  const progress=document.querySelector('#receipt-upload-progress');
  if(progress)progress.innerHTML=receiptUploadProgress();
  const form=document.querySelector('#receipt-form');if(!form)return;
  form.querySelector('[type=submit]').disabled=busy||!!pendingCommand||!writable()||!receiptUploads.some(item=>item.status==='selected');
  for(const action of ['receipt-camera','receipt-files','receipt-clear','receipt-retry']){
    const control=form.querySelector(`[data-action="${action}"]`);control.disabled=busy||!!pendingCommand||(action==='receipt-retry'&&!writable());
    if(action==='receipt-clear')control.hidden=!receiptUploads.length;
    if(action==='receipt-retry')control.hidden=!receiptUploads.some(item=>item.status==='failed');
  }
}
function renderReceipts() {
  const receipts=list('receipts').slice().reverse();
  if(!receipts.length)return '<div class="empty">保存したレシートは、ここに並びます。</div>';
  const rows=items=>items.map(r=>{
    const notes=(r.analysisNotes||[]).filter(note=>note.memo).map(note=>`<p class="analysis-note">${esc(note.memo)}</p>`).join('');
    return `<article class="receipt-row" data-receipt-status="${esc(r.status)}">
      <div class="row-head"><h3>${esc(r.fileName||'レシート')}</h3><span class="pill receipt-${esc(r.status)} ${r.status==='needsReview'?'review':''}">${{pending:'解析待ち',needsReview:'確認待ち',imported:'取込済み',failed:'保存失敗'}[r.status]||esc(r.status)}</span></div>
      <p class="muted">購入日：${esc(r.purchaseDate||'未確認')}<br>保存日時：${esc(savedTime(r.uploadedAt))}</p>
      ${notes?`<div class="receipt-notes"><p><strong>補足</strong></p>${notes}</div>`:''}
      ${r.reason?`<p class="muted">${esc(r.reason)}</p>`:''}
      ${r.archiveStatus==='archived'?'<p class="hint">処理済フォルダへ移動済み</p>':r.archiveStatus==='failed'?`<p class="notice">${esc(r.archiveError||'画像を移動できませんでした。')}<br>次に家計簿を開くと、画像の移動だけ再試行します。</p>`:''}
      ${button('receipt-image','画像を見る',r.id)}${canReanalyseReceipt(r)?button('receipt-pending',r.status==='pending'?'補足を追加':'再解析を依頼',r.id):''}${canDeleteReceipt(r)?button('delete-receipt','削除する',r.id,'quiet small negative'):''}
    </article>`;
  }).join('');
  const imported=receipts.filter(r=>r.status==='imported');
  const importedOpen=document.querySelector('#imported-receipts')?.open;
  return rows(receipts.filter(r=>r.status!=='imported'))+(imported.length?`<details id="imported-receipts" class="imported-receipts"${importedOpen?' open':''}><summary>取込済み（${imported.length}件）</summary>${rows(imported)}</details>`:'');
}
function closeReceiptReanalysis(force=false) {
  if(!force&&(busy||pendingCommand))return;
  const dialog=document.querySelector('#receipt-reanalysis');
  if(!dialog)return;
  dialog.close();dialog.remove();
}
function showReceiptReanalysis(id) {
  const receipt=list('receipts').find(r=>r.id===id);
  if(!receipt||!canReanalyseReceipt(receipt))return;
  closeReceiptReanalysis();
  const dialog=document.createElement('dialog');dialog.id='receipt-reanalysis';dialog.className='expense-detail receipt-reanalysis';dialog.setAttribute('aria-labelledby','receipt-reanalysis-title');
  const adding=receipt.status==='pending';
  dialog.innerHTML=`<h2 id="receipt-reanalysis-title">${adding?'解析の補足を追加':'再解析を依頼'}</h2><p class="muted">${esc(receipt.fileName||'レシート')}</p>${receipt.reason?`<p class="notice">確認理由：${esc(receipt.reason)}</p>`:''}<div class="analysis-notes">${(receipt.analysisNotes||[]).map(note=>`<article><p class="hint">${esc(savedTime(note.requestedAt))}</p>${note.reviewReason?`<p class="muted">確認理由：${esc(note.reviewReason)}</p>`:''}<p class="analysis-note">${esc(note.memo||'補足なしで再解析を依頼')}</p></article>`).join('')}</div><form id="receipt-reanalysis-form" data-receipt-id="${esc(id)}"><label>解析への補足${adding?'':'（任意）'}<textarea name="memo" maxlength="2000" rows="5" ${adding?'required':''} placeholder="例：購入日は10月4日、支払いは現金です。"></textarea></label><p class="hint">2,000文字まで。定期処理が次に読むときに、この補足を参考に解析します。</p><p id="receipt-reanalysis-error" class="message error" role="alert" hidden></p><div class="form-actions"><button type="submit">${adding?'補足を保存':'再解析を依頼'}</button>${button('close-reanalysis','キャンセル')}<button type="button" id="receipt-reanalysis-retry" data-action="retry-reanalysis" hidden>同じ内容で再試行</button></div></form>`;
  dialog.addEventListener('cancel',event=>{event.preventDefault();closeReceiptReanalysis();});
  document.body.append(dialog);dialog.showModal();
}

function renderRegister() {
  return heading('登録','支出、積立の移動、レシートの記録')+`<div class="tabs" role="tablist" aria-label="登録の種類">${[['expense','支出'],['transfer','積立'],['receipt','レシート']].map(([key,label])=>`<button type="button" role="tab" aria-selected="${tab===key}" data-tab="${key}">${label}</button>`).join('')}</div>`+(tab==='expense'?expenseForm():tab==='transfer'?transferForm():receiptForm());
}
function historyGroups(expenses) {
  const receipts = new Map(list('receipts').map(r=>[r.id,r]));
  const groups = new Map();
  for(const e of expenses){
    const key=e.receiptId?`receipt:${e.receiptId}`:`expense:${e.id}`;
    if(!groups.has(key))groups.set(key,{id:e.id,receipt:receipts.get(e.receiptId),items:[]});
    groups.get(key).items.push(e);
  }
  return [...groups.values()];
}
function purchaseTitle(group) {return group.receipt?(group.receipt.merchant||'レシート'):(group.items[0].description||group.items[0].category);}
function purchaseDate(group) {return group.receipt?.purchaseDate||group.items[0].useDate;}
function expenseActions(e) {return `${button('edit-expense','編集',e.id)}${button('delete-expense','削除',e.id,'danger small')}`;}
function renderHistory() {
  const expenses=list('expenses').filter(e=>e.accountingMonth===month).sort((a,b)=>b.useDate.localeCompare(a.useDate));
  const groups=historyGroups(expenses);
  const transfers=list('transfers').filter(t=>t.month===month).sort((a,b)=>b.date.localeCompare(a.date));
  return heading('履歴','計上月ごとの支出と積立の移動')+`<section class="panel"><div class="row-head"><h2>支出</h2><span class="muted">${groups.length}件 · ${yen(expenses.reduce((n,e)=>n+e.amount,0))}</span></div>${groups.length?groups.map(group=>{
    const e=group.items[0],date=purchaseDate(group),title=purchaseTitle(group);
    const methods=[...new Set(group.items.map(item=>PAYMENTS[item.paymentMethod]))].join('・');
    const fixedLabel=!group.receipt?'':group.items.every(item=>item.fixed)?' · 固定費':group.items.some(item=>item.fixed)?' · 一部固定費':'';
    return `<article class="entry history-entry"><button type="button" class="history-open" data-action="expense-detail" data-id="${esc(e.id)}" aria-label="${esc(dateLabel(date)+' '+title+'の詳細')}"><span class="entry-date">${date.slice(8)}<small>${date.slice(5,7)}月</small></span><span class="entry-copy"><span class="entry-title">${esc(title)}</span><span class="muted">${group.receipt?`${group.items.length}明細 · `:esc(expenseCategory(e))+' · '}${methods}${fixedLabel}<br>利用日 ${esc(date)} ／ 計上月 ${esc(month)}</span></span><span class="entry-right"><strong>${yen(group.items.reduce((n,item)=>n+item.amount,0))}</strong><span class="detail-cue">詳細 ›</span></span></button></article>`;
  }).join(''):'<div class="empty"><strong>この月の支出はありません。</strong>「登録」から支出を記録できます。</div>'}</section><section class="panel"><h2>積立の移動</h2>${transfers.length?transfers.map(t=>`<article class="entry"><div class="entry-date">${t.date.slice(8)}<small>${t.date.slice(5,7)}月</small></div><div><h3>${esc(savings().find(s=>s.id===t.settingId)?.name||'積立')}</h3><p class="muted">${t.kind==='deposit'?'入金':'取り崩し'} · ${esc(t.date)}${t.expenseId?' · 購入に関連付け済み':''}</p>${t.memo?`<p class="muted">${esc(t.memo)}</p>`:''}</div><div class="entry-right"><strong>${yen(t.amount)}</strong>${button('delete-transfer','削除',t.id,'danger small')}</div></article>`).join(''):'<div class="empty">この月の入金・取り崩しはありません。</div>'}</section>`;
}
function closeDetail() {
  const dialog=document.querySelector('#expense-detail');
  if(!dialog)return;
  closeImage();dialog.close();dialog.remove();
}
function showExpenseDetail(id) {
  const expense=list('expenses').find(e=>e.id===id);if(!expense)return;
  closeDetail();closeImage();
  const items=expense.receiptId?list('expenses').filter(e=>e.receiptId===expense.receiptId):[expense];
  const receipt=list('receipts').find(r=>r.id===expense.receiptId);
  const group={receipt,items},date=purchaseDate(group),title=purchaseTitle(group);
  const dialog=document.createElement('dialog');dialog.id='expense-detail';dialog.className='expense-detail';dialog.setAttribute('aria-labelledby','expense-detail-title');
  dialog.innerHTML=`<div class="row-head detail-head"><div><p class="muted">${esc(dateLabel(date))}</p><h2 id="expense-detail-title">${esc(title)}</h2></div>${button('close-detail','閉じる')}</div><p class="hint">金額は数量分の合計です。</p><div class="purchase-items">${items.map(e=>`<article class="purchase-item" data-expense-id="${esc(e.id)}"><div class="row-head"><h3>${esc(e.description||e.category)}</h3><strong class="number">${yen(e.amount)}</strong></div><p class="muted">${esc(expenseCategory(e))}${e.quantity!=null?' × '+e.quantity:' · 数量未確認'} · ${PAYMENTS[e.paymentMethod]}</p><p class="muted">利用日 ${esc(e.useDate)} ／ 計上月 ${esc(e.accountingMonth)}</p>${e.fundingSettingId?`<p class="muted">積立：${esc(savings().find(x=>x.id===e.fundingSettingId)?.name||'未設定')}</p>`:''}${e.memo?`<p class="muted">${esc(e.memo)}</p>`:''}${sessionRole==='editor'?`<div class="entry-actions">${expenseActions(e)}</div>`:''}</article>`).join('')}</div><div class="account-line emphasis"><span>購入合計</span><strong>${yen(items.reduce((n,e)=>n+e.amount,0))}</strong></div>${items.some(e=>e.accountingMonth!==month)?`<p class="hint">${esc(monthLabel(month))}に計上：${yen(items.filter(e=>e.accountingMonth===month).reduce((n,e)=>n+e.amount,0))}。履歴の合計は表示月の明細だけです。</p>`:''}${receipt?`<div class="form-actions">${button('receipt-image','レシート画像を見る',receipt.id)}</div>`:''}`;
  dialog.addEventListener('cancel',event=>{event.preventDefault();closeDetail();});
  dialog.addEventListener('click',event=>{if(event.target===dialog){const rect=dialog.getBoundingClientRect();if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)closeDetail();}});
  document.body.append(dialog);dialog.showModal();
}
function settingForm() {
  const s=settingEdit||{kind:'fixed',name:'',plannedAmount:'',paymentMethod:'bank',openingBalance:0,targetAmount:0,active:true};
  return `<section class="panel scroll-anchor" id="setting-panel"><h2>${settingEdit?'設定を編集':'毎月の項目を追加'}</h2>${formStart('setting-form')}<label>種類<select name="kind" ${settingEdit?'disabled':''}>${options(['fixed','saving'],s.kind,k=>k==='fixed'?'固定費':'積立')}</select></label>${field('name','名前',s.name,'text','required maxlength="100"')}${moneyField('plannedAmount','毎月の予定金額（円）',s.plannedAmount)}${paymentField(s.paymentMethod)}${moneyField('openingBalance','開始残高（積立）',s.openingBalance)}${moneyField('targetAmount','目標金額（積立・任意）',s.targetAmount,'')}<label class="full">メモ<textarea name="memo" maxlength="500">${esc(s.memo)}</textarea></label>${formEnd(settingEdit?'設定を保存':'項目を追加',settingEdit?'cancel-setting':'')}<p class="hint">固定費は現金・銀行・カードすべて、毎月1日付・当月分として予定額を自動記録します。0円は記録しません。変更は次に作る月の予定へ反映し、作成済みの予定・実績は変えません。</p></section>`;
}
function updateSettingFields() {
  const form=document.querySelector('#setting-form');
  if(!form)return;
  const saving=form.elements.kind.value==='saving';
  for(const name of ['openingBalance','targetAmount']){
    const input=form.elements[name];input.closest('label').hidden=!saving;input.disabled=!saving;
  }
}
function renderSettings() {
  const plans=list('plans').filter(p=>p.month===month&&p.kind==='saving');
  const total=kind=>'¥'+list('settings').filter(s=>s.active&&s.kind===kind).reduce((sum,s)=>sum+BigInt(s.plannedAmount),0n).toLocaleString('ja-JP');
  const totals=`<section class="panel settings-totals" aria-label="毎月の設定額の合計"><h2>月額の合計</h2><div class="account-line"><span>積立</span><strong class="number" data-setting-total="saving">${total('saving')}</strong></div><div class="account-line"><span>固定費</span><strong class="number" data-setting-total="fixed">${total('fixed')}</strong></div><p class="hint">毎月の設定額の合計です。停止中の項目や、この月だけの予定変更は含みません。</p></section>`;
  const groups=['saving','fixed'].map(kind=>{
    const label=kind==='fixed'?'固定費':'積立',items=list('settings').filter(s=>s.kind===kind);
    return `<section class="panel settings-group settings-group--${kind}" data-setting-kind="${kind}" aria-label="${label}の設定"><h2>${label}</h2>${items.length?items.map(s=>`<div class="setting-row"><div class="row-head"><div class="setting-copy"><h3>${esc(s.name)}</h3><span class="muted">${label}${kind==='fixed'?' · '+PAYMENTS[s.paymentMethod]:''} · ${yen(s.plannedAmount)} / 月${!s.active?' · 停止中':''}</span></div><div class="setting-actions">${button('edit-setting','編集',s.id)}${button('toggle-setting',s.active?'停止':'再開',s.id)}</div></div></div>`).join(''):`<p class="hint">${label}はありません。</p>`}</section>`;
  }).join('');
  return heading('毎月の設定','固定費と積立の予定')+totals+groups+`${settingForm()}<section class="panel"><h2>${esc(month)} の予定</h2><p class="hint">積立の予定をこの月だけ変えたいときに。予定の変更だけでは入金実績は増えません。</p>${plans.length?plans.map(p=>`<form class="monthly-form" data-plan-id="${esc(p.id)}"><h3>${esc(p.name)} <span class="pill">${p.kind==='saving'?'積立':'固定費'}</span></h3><div class="form-grid">${moneyField('plannedAmount','この月の予定金額',p.plannedAmount)}<label>メモ<input name="memo" value="${esc(p.memo)}" maxlength="500"></label></div><div class="form-actions"><button type="submit" class="quiet">この月の予定を保存</button></div></form>`).join(''):'<div class="empty">この月の積立予定はありません。積立を追加すると、今月以降の予定が作られます。</div>'}</section>`;
}

function formKey(form) { return form.id || (form.dataset.planId?'plan:'+form.dataset.planId:form.dataset.settingId?'saving:'+form.dataset.settingId:''); }
function render(preserveInteraction=false) {
  const focused=document.activeElement,scroll={x:window.scrollX,y:window.scrollY};
  const forms=preserveInteraction?Array.from(main.querySelectorAll('form')).filter(form=>dirtyForms.has(form)||form.contains(focused)||(form.id==='receipt-form'&&receiptUploads.length)).map(form=>[formKey(form),form]):[];
  const focusKey=preserveInteraction&&main.contains(focused)?{id:focused.id,page:focused.dataset.page,tab:focused.dataset.tab,action:focused.dataset.action,item:focused.dataset.id}:null;
  const incomeVisible=preserveInteraction&&document.querySelector('#income-edit')?.hidden===false;
  const details=preserveInteraction?Array.from(main.querySelectorAll('details')).map(el=>el.open):[];
  if(!preserveInteraction)closeDetail();
  if (!state) return renderAuth();
  if(!preserveInteraction||(imagePreview&&main.contains(imagePreview.host)))closeImage();
  document.querySelector('#navigation').hidden=false;
  document.querySelector('#logout').hidden=false;
  document.querySelector('#mode-note').hidden=!transport?.isDemo;
  document.querySelector('#mode-note').textContent=transport?.isDemo?'サンプルを表示中 · 入力は保存されません':' ';
  main.innerHTML=page==='home'?renderHome():page==='register'?renderRegister():page==='history'?renderHistory():renderSettings();
  if(sessionRole==='viewer'){
    if(page==='register'&&!preserveInteraction)main.innerHTML=heading('閲覧のみ','このアカウントでは記録の確認ができます。')+'<section class="panel"><p>支出や積立の変更は、編集できるアカウントでログインしてください。</p></section>';
    if(!preserveInteraction)main.querySelectorAll('form,[data-action="toggle-income"],[data-action="go-transfer"],[data-action="planned-deposit"],[data-action="custom-deposit"],[data-action="toggle-deposit-skip"],[data-action="funded-withdraw"],[data-action="edit-expense"],[data-action="delete-expense"],[data-action="delete-transfer"],[data-action="edit-setting"],[data-action="toggle-setting"]').forEach(el=>el.hidden=true);
    document.querySelector('#mode-note').hidden=false;document.querySelector('#mode-note').textContent='閲覧のみ';
  }
  document.querySelectorAll('[data-page]').forEach(el=>{if(el.dataset.page===page)el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');});
  updateTransferBalance();
  updateSettingFields();
  updateExpenseCategory();
  if(preserveInteraction){
    for(const [key,original] of forms){const replacement=Array.from(main.querySelectorAll('form')).find(form=>formKey(form)===key);if(replacement)replacement.replaceWith(original);}
    main.querySelectorAll('details').forEach((el,index)=>{if(index<details.length)el.open=details[index];});
    if(incomeVisible&&document.querySelector('#income-edit'))document.querySelector('#income-edit').hidden=false;
    // Original form nodes retain values, file selections and selection ranges.
    if(focused?.isConnected)focused.focus({preventScroll:true});
    else if(focusKey){const replacement=Array.from(main.querySelectorAll('input,button,select,textarea')).find(el=>focusKey.id?el.id===focusKey.id:focusKey.tab?el.dataset.tab===focusKey.tab:focusKey.action?el.dataset.action===focusKey.action&&el.dataset.id===focusKey.item:false);replacement?.focus({preventScroll:true});}
    window.scrollTo(scroll.x,scroll.y);
    updateTransferBalance();
  }
  setBusy(busy);
  updateSyncNotice();
}
function setBusy(value) {
  busy=value;
  updateReceiptReviewNotice();
  document.querySelectorAll('form button[type="submit"], [data-action="delete-expense"], [data-action="delete-transfer"], [data-action="delete-receipt"], [data-action="receipt-pending"], [data-action="close-reanalysis"], [data-action="toggle-setting"], [data-action="custom-deposit"], [data-action="cancel-custom-deposit"], [data-action="toggle-deposit-skip"]').forEach(el=>el.disabled=value || !!pendingCommand);
  document.querySelectorAll('.custom-deposit-form [name="amount"]').forEach(el=>el.readOnly=value||!!pendingCommand);
  const plannedDeposits=document.querySelectorAll('[data-action="planned-deposit"]');
  const savingSummary=plannedDeposits.length?summary().savings:[];
  plannedDeposits.forEach(el=>{
    const item=savingSummary.find(item=>item.settingId===el.dataset.id);
    el.disabled=value||!!pendingCommand||!item||item.depositSkipped||item.planned<=0||item.deposited>=item.planned;
  });
  document.querySelectorAll('[data-action="custom-deposit"], [data-action="toggle-deposit-skip"]').forEach(el=>{
    const item=savingSummary.find(item=>item.settingId===el.dataset.id);
    el.disabled=value||!!pendingCommand||!item||(el.dataset.action==='custom-deposit'?item.depositSkipped:item.deposited>0);
  });
  document.querySelector('#retry').disabled=value;
  main.setAttribute('aria-busy',String(value));
  updateReceiptUploads();
  const retry=document.querySelector('#receipt-reanalysis-retry');if(retry){retry.hidden=!pendingCommand;retry.disabled=value;}
  const memo=document.querySelector('#receipt-reanalysis-form textarea');if(memo)memo.readOnly=value||!!pendingCommand;
  if(!writable())document.querySelectorAll('form button[type="submit"],#retry,[data-action="retry-reanalysis"],[data-action="receipt-retry"],[data-action="planned-deposit"],[data-action="toggle-deposit-skip"],[data-action="delete-expense"],[data-action="delete-transfer"],[data-action="delete-receipt"],[data-action="toggle-setting"]').forEach(el=>el.disabled=true);
  document.querySelectorAll('[data-action="receipt-image"]').forEach(el=>el.disabled=dataPhase!=='ready');
  document.querySelectorAll('form').forEach(form=>{if(staleDraftForms.has(form))form.querySelectorAll('[type="submit"]').forEach(el=>el.disabled=true);});
}
async function mutate(type,payload,onSuccess=()=>render(),exact=null) {
  if (busy || (pendingCommand && !exact) || !writable()) return;
  clearMessages();
  const command=exact||{type,payload,operationId:crypto.randomUUID(),expectedRevision:state.revision};
  const epoch=authEpoch;
  pendingSuccess=onSuccess;
  setBusy(true);
  try {
    const response=command.type==='uploadReceipt'?await transport.uploadReceipt({...command.payload,operationId:command.operationId}):await transport.mutate(command);
    if(!acceptSessionResult(epoch))return;
    state=response.state;
    refreshEditModels(state);
    retainSnapshot();
    pendingCommand=null; document.querySelector('#pending').hidden=true;
    const successNotice=onSuccess(response.result);
    message(typeof successNotice==='string'?successNotice:'保存しました。');
  } catch(error) {
    if(!acceptSessionResult(epoch))return;
    if(authFailure(error)){await expireSession('ログインの有効期限が切れました。Googleでログインし直してください。');return;}
    if(error.code==='CONFLICT'){
      try{
        const latest=await transport.load();
        if(!acceptSessionResult(epoch))return;
        const changed=protectChangedDrafts(displayState(state),displayState(latest));
        state=latest;retainSnapshot();pendingCommand=null;pendingSuccess=null;document.querySelector('#pending').hidden=true;
        if((page==='home'&&['saveTransfer','setDepositSkipped'].includes(command.type))||command.type==='deleteReceipt')render();
        message(changed?'入力中の記録が別の場所で変更されました。入力は残しています。最新の記録を開き直してから保存してください。':'最新情報を読み込みました。入力内容を確認して、もう一度保存してください。',true);return;
      }catch(failure){
        // The conflict reload may finish after logout and a new login. Its
        // failure belongs to the captured owner just as its success does.
        if(!acceptSessionResult(epoch))return;
        if(authFailure(failure)){await logout();return;}
      }
    }
    if(!acceptSessionResult(epoch))return;
    const retryable = ['SAVE_FAILED','TIMEOUT','NETWORK','NETWORK_ERROR','TRANSPORT_ERROR','CONNECTION_ERROR'].includes(error.code) || /timeout|timed out|通信|接続|ネットワーク|fetch/i.test(error.message);
    if (retryable) { pendingCommand=command;document.querySelector('#pending').hidden=false; }
    message(error.message||'保存できませんでした。入力を確認してください。',true);
  } finally { if(epoch===authEpoch)setBusy(false); }
}
async function ensureMonth(preserveInteraction=false) {
  if (materialized.has(month)||!writable()) return;
  const captured=month;
  const existing=new Set(list('plans').filter(plan=>plan.month===captured).map(plan=>plan.settingId));
  const missing=list('settings').some(setting=>setting.active&&!existing.has(setting.id));
  if(captured<today().slice(0,7)||!missing){materialized.add(captured);return;}
  await mutate('materializeMonth',{month:captured},()=>{materialized.add(captured);render(preserveInteraction);});
}
function closeImage() {
  imageRequest++;
  if(!imagePreview)return;
  imagePreview.host.remove();URL.revokeObjectURL(imagePreview.url);imagePreview=null;
}
async function loadSession(demo=false, initialState=null) {
  const epoch=authEpoch;
  const loaded=initialState||await transport.load();
  if(!acceptSessionResult(epoch))return;
  displayState(loaded);
  state=loaded;
  if(demo)transport.isDemo=true;
  dataPhase='ready';retainSnapshot();
  render();
  if(!demo)performance.mark('household:latest-rendered');
  await ensureMonth();
  if(epoch!==authEpoch)return;
  if(!pendingCommand)message('');
}
function switchPage(next) {page=next;clearMessages();render();main.focus({preventScroll:true});window.scrollTo({top:0,behavior:'auto'});}
function getForm(form) {return Object.fromEntries(new FormData(form).entries());}
const num = value => Number(value || 0);

document.addEventListener('submit',async event=>{
  const form=event.target;if(!(form instanceof HTMLFormElement))return;
  event.preventDefault();if(!writable() || staleDraftForms.has(form) || !form.reportValidity() || busy || pendingCommand)return;
  const p=getForm(form);
  if(form.id==='expense-form'){
    const plan=list('plans').find(x=>x.id===p.planId);
    const payload={...editing,...p,id:editing?.id||crypto.randomUUID(),quantity:p.quantity?Number(p.quantity):null,amount:num(p.amount),fixed:!!plan||p.fixed==='on',settingId:plan?.settingId||'',planId:plan?.id||'',fundingSettingId:p.fundingSettingId||'',manualEdited:!!editing};
    if(plan&&plan.month!==p.accountingMonth)delete payload.planId;
    await mutate('upsertExpense',payload,()=>{editing=null;render();if(payload.accountingMonth!==month)return `保存しました。計上月は${monthLabel(payload.accountingMonth)}です。`;});
  } else if(form.id==='income-form')await mutate('saveIncome',{month:form.dataset.targetMonth,amount:num(p.amount)});
  else if(form.id==='bill-form')await mutate('saveBill',{month:form.dataset.targetMonth,confirmedAmount:num(p.confirmedAmount),memo:p.memo});
  else if(form.matches('.custom-deposit-form')){
    const item=summary().savings.find(item=>item.settingId===form.dataset.settingId);
    if(item&&!item.depositSkipped)await depositSavings(item,num(p.amount),p.date);
  } else if(form.id==='transfer-form'){
    if(p.kind==='deposit')p.expenseId='';
    await mutate('saveTransfer',{...p,id:crypto.randomUUID(),month:p.date.slice(0,7),amount:num(p.amount)},()=>{transferPreset=null;render();});
  } else if(form.id==='setting-form'){
    const isNew=!settingEdit;
    await mutate('saveSetting',{...settingEdit,...p,id:settingEdit?.id||crypto.randomUUID(),kind:settingEdit?.kind||p.kind,plannedAmount:num(p.plannedAmount),openingBalance:(settingEdit?.kind||p.kind)==='saving'?num(p.openingBalance):0,targetAmount:(settingEdit?.kind||p.kind)==='saving'?num(p.targetAmount):0,active:settingEdit?.active??true},()=>{settingEdit=null;if(isNew)materialized.delete(month);render();if(isNew)setTimeout(()=>ensureMonth(),0);});
  } else if(form.matches('[data-plan-id]')){
    const plan=list('plans').find(x=>x.id===form.dataset.planId);
    await mutate('savePlan',{...plan,plannedAmount:num(p.plannedAmount),memo:p.memo});
  } else if(form.id==='receipt-reanalysis-form'){
    await mutate('requestReceiptReanalysis',{receiptId:form.dataset.receiptId,memo:p.memo},()=>{closeReceiptReanalysis(true);render();return '解析待ちにしました。次の定期処理で補足を参考に解析します。';});
  } else if(form.id==='receipt-form')await uploadReceipts();
});
document.addEventListener('input',event=>{if(event.target.form)dirtyForms.add(event.target.form);if(event.target.closest('#transfer-form'))updateTransferBalance();});

document.addEventListener('change',async event=>{
  const el=event.target;
  if(el.form)dirtyForms.add(el.form);
  if(el.closest('#receipt-form') && el.type==='file'){
    if(busy||pendingCommand)return;
    receiptUploads.push(...Array.from(el.files||[],file=>({file,name:file.name,operationId:crypto.randomUUID(),status:'selected',payload:null,error:''})));
    el.value='';clearMessages();updateReceiptUploads();return;
  }
  if(el.id==='month'){
    if(busy||pendingCommand){el.value=month;message('処理中の保存を確認してから月を変えてください。',true);return;}
    if(!/^\d{4}-\d{2}$/.test(el.value))return;
    month=el.value;editing=null;transferPreset=null;render();await ensureMonth();
  }
  if(el.closest('#expense-form') && (el.name==='useDate'||el.name==='paymentMethod'||el.name==='fixed')){
    const f=el.form;const date=f.elements.useDate.value;
    if(date){if(f.elements.fixed.checked)f.elements.useDate.value=date.slice(0,7)+'-01';f.elements.accountingMonth.value=!f.elements.fixed.checked&&f.elements.paymentMethod.value==='card'?D.cardMonth(date):date.slice(0,7);}
  }
  if(el.closest('#expense-form') && el.name==='planId'){
    const p=list('plans').find(x=>x.id===el.value);if(p){const f=el.form;f.elements.amount.value=p.plannedAmount;f.elements.paymentMethod.value=p.paymentMethod;f.elements.description.value=p.name;f.elements.fixed.checked=true;f.elements.useDate.value=p.month+'-01';f.elements.accountingMonth.value=p.month;}
  }
  if(el.closest('#expense-form')){
    updateExpenseCategory();
    const accounting=el.form.elements.accountingMonth.value;
    if(accounting){
      document.querySelector('#accounting-label').textContent=monthLabel(accounting);
      const selector=el.form.elements.planId,chosen=selector.value;
      selector.innerHTML=settingOptions(fixedPlansForMonth(accounting),chosen,'予定を選ばない');
    }
  }
  if(el.closest('#transfer-form') && el.name==='expenseId'){
    const expense=list('expenses').find(e=>e.id===el.value);if(expense){const f=el.form;f.elements.kind.value='withdrawal';f.elements.amount.value=withdrawalRemaining(expense);if(expense.fundingSettingId)f.elements.settingId.value=expense.fundingSettingId;}
  }
  if(el.closest('#transfer-form'))updateTransferBalance();
  if(el.closest('#setting-form')&&el.name==='kind')updateSettingFields();
});
document.addEventListener('click',async event=>{
  const homeLink=event.target.closest('.brand');if(homeLink&&state){event.preventDefault();if(!busy&&!pendingCommand)switchPage('home');return;}
  const btn=event.target.closest('button');if(!btn)return;
  if(btn.id==='demo-login'){
    try{clearSession();clearSnapshot();rememberSession(null);authEpoch++;sessionRole='editor';transport?.close?.();transport=createDemoTransport();transport.isDemo=true;await loadSession(true);}catch(error){message(error.message,true);}return;
  }
  if(btn.id==='snapshot-retry'){
    if(dataPhase!=='error'||!activeSession||!config)return;
    authEpoch++;transport?.close?.();transport=createTransport(config);clearMessages();await restoreSavedSession(activeSession,transport,config,authEpoch);return;
  }
  if(btn.id==='restore-retry'){authEpoch++;transport?.close?.();clearMessages();await initializeConfig();return;}
  if(btn.id==='google-login'){
    if(!googleClient||loginLoading||connectionRetry)return;
    loginExpectedSession=storedIdentity(config);
    // Start the server challenge alongside the popup, retaining the click's user gesture.
    loginPreparation=prepareLogin(transport);
    loginLoading=true;clearMessages();
    try{googleClient.requestCode();}catch(error){loginLoading=false;message(error.message,true);}
    renderAuth();return;
  }
  if(btn.id==='logout'){await logout();return;}
  if(btn.id==='retry'||btn.dataset.action==='retry-reanalysis'){if(pendingCommand)await mutate(null,null,pendingSuccess,pendingCommand);return;}
  if(busy&&(btn.dataset.page||btn.dataset.tab||btn.dataset.action)){message('保存が終わるまでお待ちください。入力はこの画面に残っています。',true);return;}
  if(pendingCommand&&(btn.dataset.page||btn.dataset.tab||btn.dataset.action)){message('同じ内容で再試行して保存結果を確認してください。入力はこの画面に残っています。',true);return;}
  if(btn.dataset.page){if(btn.dataset.page==='register'){tab='receipt';editing=null;transferPreset=null;}switchPage(btn.dataset.page);return;}
  if(btn.dataset.tab){tab=btn.dataset.tab;render();return;}
  const action=btn.dataset.action,id=btn.dataset.id;
  if(action==='review-receipts'){
    if(!state||sessionRole==='viewer'||!list('receipts').some(receipt=>receipt.status==='needsReview'))return;
    tab='receipt';editing=null;transferPreset=null;switchPage('register');
    document.querySelector('#saved-receipts').open=true;
    const target=document.querySelector('.receipt-row[data-receipt-status="needsReview"]');
    if(target){target.tabIndex=-1;target.focus({preventScroll:true});target.scrollIntoView({block:'start'});}
    return;
  }
  if(action==='receipt-camera'||action==='receipt-files'){document.querySelector(`#${action}`).click();return;}
  if(action==='receipt-clear'){receiptUploads=[];updateReceiptUploads();clearMessages();return;}
  if(action==='receipt-retry'){await uploadReceipts(true);return;}
  if(action==='expense-detail'){showExpenseDetail(id);return;}
  if(action==='close-detail'){closeDetail();return;}
  if(action==='toggle-income'){const panel=document.querySelector('#income-edit');panel.hidden=!panel.hidden;if(!panel.hidden)panel.querySelector('input').focus();}
  if(action==='planned-deposit'){
    const item=summary().savings.find(item=>item.settingId===id);
    if(!item||item.depositSkipped||item.planned<=0||item.deposited>=item.planned)return;
    await depositSavings(item,item.planned,savingsDepositDate());
  }
  if(action==='custom-deposit'){
    if(sessionRole==='viewer')return;
    if(summary().savings.find(item=>item.settingId===id)?.depositSkipped)return;
    const form=btn.closest('.saving-row').querySelector('.custom-deposit-form');
    form.hidden=!form.hidden;btn.setAttribute('aria-expanded',String(!form.hidden));
    if(!form.hidden){form.reset();const date=savingsDepositDate();form.elements.date.value=date;form.querySelector('[data-deposit-date]').textContent=date;form.elements.amount.focus();form.elements.amount.select();}
  }
  if(action==='cancel-custom-deposit'){
    const form=btn.closest('.custom-deposit-form'),opener=form.closest('.saving-row').querySelector('[data-action="custom-deposit"]');
    form.hidden=true;opener.setAttribute('aria-expanded','false');opener.focus();
  }
  if(action==='toggle-deposit-skip'){
    const item=summary().savings.find(item=>item.settingId===id),target=month;
    if(!item||item.deposited>0)return;
    const skipped=!item.depositSkipped;
    await mutate('setDepositSkipped',{settingId:id,month:target,skipped},()=>{render();return `${monthLabel(target)}の${item.name}を${skipped?'入金なしにしました':'入金なしから戻しました'}。`;});
  }
  if(action==='go-transfer'){tab='transfer';switchPage('register');}
  if(action==='edit-expense'){closeDetail();editing={...list('expenses').find(e=>e.id===id)};tab='expense';switchPage('register');}
  if(action==='cancel-expense'){editing=null;render();}
  if(action==='delete-expense' && confirm('この支出を削除しますか？'))await mutate('deleteExpense',{id});
  if(action==='delete-transfer' && confirm('この積立の移動を削除しますか？'))await mutate('deleteTransfer',{id});
  if(action==='edit-setting'){settingEdit={...list('settings').find(s=>s.id===id)};render();document.querySelector('#setting-panel').scrollIntoView({block:'start'});}
  if(action==='cancel-setting'){settingEdit=null;render();}
  if(action==='toggle-setting'){const setting=list('settings').find(s=>s.id===id);await mutate('saveSetting',{...setting,active:!setting.active});}
  if(action==='funded-withdraw'){
    const e=list('expenses').find(x=>x.id===id);transferPreset={kind:'withdrawal',expenseId:id,settingId:e.fundingSettingId,amount:withdrawalRemaining(e),date:today()};tab='transfer';switchPage('register');message(e.paymentMethod==='card'?'カードの支払いが済んでいることを確認し、実際の移動日を入力して保存してください。':'実際に積立から支払った日と金額を確認して保存してください。');
  }
  if(action==='receipt-image')await showImage(id,btn);
  if(action==='close-image'){
    const opener=btn.closest('.receipt-row, #expense-detail')?.querySelector('[data-action="receipt-image"]');
    closeImage();opener?.focus();
  }
  if(action==='receipt-pending')showReceiptReanalysis(id);
  if(action==='close-reanalysis')closeReceiptReanalysis();
  if(action==='delete-receipt'){
    const receipt=list('receipts').find(item=>item.id===id);
    if(!receipt || !canDeleteReceipt(receipt))return;
    if(confirm('この未取込レシートを削除しますか？削除すると解析・取込の対象から外れ、元に戻せません。'))await mutate('deleteReceipt',{id},()=>{closeImage();render();return 'レシートを削除しました。';});
  }
});

async function uploadReceipts(retry=false) {
  if(busy||pendingCommand||!writable())return;
  const items=receiptUploads.filter(item=>item.status===(retry?'failed':'selected'));
  if(!items.length)return;
  const epoch=authEpoch,currentTransport=transport;
  // Retain the ID and payload for uncertain responses; never resend successes.
  items.forEach(item=>{item.status='selected';item.error='';});
  clearMessages();setBusy(true);
  try{
    for(const item of items){
      if(!acceptSessionResult(epoch))return;
      try{
        if(!item.payload){
          item.status='preparing';updateReceiptUploads();
          const file=item.file;
          if(!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>8*1024*1024)throw new Error('JPEG・PNG・WebPの画像を8MB以内で選んでください。');
          const bytes=new Uint8Array(await file.arrayBuffer());
          if(!acceptSessionResult(epoch))return;
          const digest=await crypto.subtle.digest('SHA-256',bytes);
          if(!acceptSessionResult(epoch))return;
          const imageHash=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
          let raw='';for(let i=0;i<bytes.length;i+=0x8000)raw+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
          item.payload={imageHash,fileName:file.name,mimeType:file.type,base64:btoa(raw),operationId:item.operationId};
        }
        item.status='sending';updateReceiptUploads();
        const response=await currentTransport.uploadReceipt(item.payload);
        if(!acceptSessionResult(epoch))return;
        state=response.state;refreshEditModels(state);retainSnapshot();item.status='saved';item.payload=null;item.file=null;
      }catch(error){
        if(!acceptSessionResult(epoch))return;
        item.status='failed';item.error=error.message||'保存結果を確認できませんでした。同じ写真で再送してください。';
        if(['AUTH_REQUIRED','AUTH_FORBIDDEN','UNAUTHENTICATED','UNAUTHORIZED'].includes(error.code)){
          await expireSession('ログインの有効期限が切れました。再ログイン後、未保存の写真を選んでください。');return;
        }
      }
      updateReceiptUploads();
    }
    const saved=items.filter(item=>item.status==='saved').length;
    receiptUploads=receiptUploads.filter(item=>item.status!=='saved');
    render();
    const failed=receiptUploads.filter(item=>item.status==='failed').length;
    const savedMessage=saved?`${saved}枚の画像を保存しました。`:'';
    message(failed?`${savedMessage}${failed}枚を保存できませんでした。写真ごとの表示を確認してください。`:savedMessage,!!failed);
  }finally{if(epoch===authEpoch)setBusy(false);}
}
async function showImage(id,trigger) {
  if(dataPhase!=='ready')return;
  if(!list('receipts').some(receipt=>receipt.id===id))return;
  const target=trigger.closest('.receipt-row, #expense-detail');
  if(!target)return;
  clearMessages();closeImage();const epoch=authEpoch,request=imageRequest;
  const label=trigger.textContent;
  trigger.disabled=true;trigger.textContent='画像を読み込み中…';
  target.querySelector('.image-error')?.remove();
  try{
    const result=await transport.receiptImage(id);if(!acceptSessionResult(epoch)||request!==imageRequest||!target.isConnected)return;
    const parsed=/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(result.dataUrl||'');const base64=result.base64||result.data||parsed?.[2];const mime=result.mimeType||parsed?.[1]||'image/jpeg';
    if(!['image/jpeg','image/png','image/webp'].includes(mime) || typeof base64!=='string')throw new Error('画像データを確認できませんでした。');
    const raw=atob(base64);const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));const url=URL.createObjectURL(new Blob([bytes],{type:mime}));
    const host=document.createElement('section');host.dataset.imagePreview='';
    imagePreview={host,url};
    host.innerHTML=`<div class="image-panel"><div class="row-head"><h3>レシート画像</h3>${button('close-image','閉じる')}</div><img class="private-image" src="${esc(url)}" alt="保存したレシート画像"></div>`;
    target.append(host);
    host.scrollIntoView({block:target.id==='expense-detail'?'start':'nearest'});
  }catch(error){
    if(!acceptSessionResult(epoch)||request!==imageRequest||!target.isConnected)return;
    if(authFailure(error)){await expireSession('ログインの有効期限が切れました。Googleでログインし直してください。');return;}
    const alert=document.createElement('p');alert.className='message error image-error';alert.setAttribute('role','alert');alert.textContent=error.message||'画像を取得できませんでした。';target.append(alert);
  }finally{if(trigger.isConnected){trigger.disabled=dataPhase!=='ready';trigger.textContent=label;}}
}
function resetPrivateSession() {
  receiptUploads=[];
  rememberSession(null,false);dataPhase='loading';authEpoch++;closeImage();const previous=transport;
  state=null;pendingCommand=null;pendingSuccess=null;editing=null;settingEdit=null;transferPreset=null;materialized.clear();page='register';tab='receipt';busy=false;loginLoading=false;sessionRole='editor';restoreRetry=false;connectionRetry=false;loginPreparation=null;
  main.replaceChildren();document.querySelector('#pending').hidden=true;document.querySelector('#mode-note').hidden=true;clearMessages();
  transport=null;renderAuth();
  return previous;
}
async function followStoredSession() {
  // Another tab owns the new identity. Discard this tab's old responses and UI,
  // leaving the new credentials/snapshot and remote session untouched.
  const previous=resetPrivateSession();previous?.close?.();
  const epoch=authEpoch;
  try{await initializeConfig();}catch(error){if(epoch===authEpoch)message(error.message,true);}
}
async function logout() {
  const current=config?storedIdentity(config):null;
  if(current&&current!==activeSession?.session){await followStoredSession();return;}
  clearSession();clearSnapshot();const previous=resetPrivateSession();
  const epoch=authEpoch;
  // Clear the UI/storage immediately even if the revocation request is slow/offline.
  Promise.resolve(previous?.logout?.()).catch(()=>{}).finally(()=>previous?.close?.());
  try{await initializeConfig();}catch(error){if(epoch===authEpoch)message(error.message,true);}
  return epoch;
}
async function expireSession(notice) {
  const signedOutEpoch=await logout();
  if(signedOutEpoch===authEpoch&&!activeSession&&!state)message(notice,true);
}
function updateExpenseCategory() {
  const form=document.querySelector('#expense-form');if(!form)return;
  const control=form.elements.category, fixed=form.elements.fixed.checked||!!form.elements.planId.value;
  const label=control.closest('label');
  if(fixed&&control.tagName==='SELECT'){
    form.dataset.purchaseCategory=control.value;
    label.innerHTML='分類<input name="category" value="固定費" readonly>';
  }else if(!fixed&&control.tagName==='INPUT'){
    const previous=CATEGORIES.includes(form.dataset.purchaseCategory)?form.dataset.purchaseCategory:'その他';
    label.innerHTML=`分類<select name="category">${options(CATEGORIES,previous)}</select>`;
  }
}
function prepareLogin(loginTransport) {
  const preparedAt=Date.now();
  const preparation=loginTransport.prepareLogin().then(value=>({...value,preparedAt}));
  // A popup may be cancelled before its callback ever observes this promise.
  preparation.catch(()=>{});
  return preparation;
}
async function restoreSavedSession(saved, loginTransport, loginConfig, epoch) {
  if(!acceptSessionResult(epoch,saved,loginConfig))return;
  const preview=!!state;
  rememberSession(saved,true);dataPhase=preview?'refreshing':'loading';
  loginLoading=!preview;
  if(preview){updateSyncNotice();setBusy(false);}else renderAuth();
  try{
    const restored=await loginTransport.restore(saved,{load:true});
    if(!acceptSessionResult(epoch,saved,loginConfig))return;
    if(!validSession(restored)||!['editor','viewer'].includes(restored.role))throw Object.assign(new Error('Googleでログインし直してください。'),{code:'UNAUTHENTICATED'});
    displayState(restored.state);
    const changed=preview&&protectChangedDrafts(displayState(state),displayState(restored.state));
    sessionRole=restored.role;rememberSession(restored,true);dataPhase='ready';
    restoreRetry=false;connectionRetry=false;
    const savedResult=saveSession(loginConfig,restored);
    if(preview){state=restored.state;retainSnapshot();render(true);performance.mark('household:latest-rendered');await ensureMonth(true);}
    else await loadSession(false,restored.state);
    if(epoch!==authEpoch)return;
    sessionSaveNotice(savedResult);
    if(changed)message('入力中の記録が別の場所で変更されました。入力は残しています。最新の記録を開き直してから保存してください。',true);
  }catch(error){
    if(!acceptSessionResult(epoch,saved,loginConfig))return;
    if(authFailure(error)){await expireSession('ログインの有効期限が切れました。Googleでログインし直してください。');return;}
    if(preview){dataPhase='error';updateSyncNotice();setBusy(false);}
    else {restoreRetry=true;connectionRetry=error.code==='CONNECTION';message(error.message||'家計簿を読み込めませんでした。通信を確認して再読み込みしてください。',true);}
  }finally{if(epoch===authEpoch)loginLoading=false;}
}
async function initializeConfig() {
  const epoch=authEpoch;
  config=null;googleClient=null;loginPreparation=null;loginLoading=false;restoreRetry=false;connectionRetry=false;
  let nextConfig=null;
  try{const response=await fetch('./runtime-config.json',{cache:'no-store'});if(response.ok)nextConfig=await response.json();}catch{}
  if(epoch!==authEpoch)return;
  config=nextConfig;
  if(config?.mode!=='google' || !config.clientId || !config.bridgeUrl){config=null;renderAuth();return;}
  transport=createTransport(config);const loginTransport=transport;const loginConfig=config;
  const saved=readSession(config);
  if(saved){
    // Own the pending identity before the asynchronous digest can yield to a
    // cross-tab login/logout event, even while no preview has been rendered.
    rememberSession(saved,true);
    const snapshot=await readSnapshot(config,saved);
    if(!acceptSessionResult(epoch,saved,loginConfig))return;
    if(snapshot){state=snapshot.state;sessionRole=snapshot.role;dataPhase='refreshing';rememberSession(saved);render();performance.mark('household:snapshot-rendered');}
    await restoreSavedSession(saved,loginTransport,loginConfig,epoch);
    if(epoch!==authEpoch||state)return;
  }else clearSnapshot();
  renderAuth();
  try{
    await new Promise((resolve,reject)=>{if(globalThis.google?.accounts?.oauth2){resolve();return;}const script=document.createElement('script');script.src='https://accounts.google.com/gsi/client';script.async=true;script.onload=resolve;script.onerror=()=>reject(new Error('Googleログインを読み込めませんでした。通信を確認して再読み込みしてください。'));document.head.append(script);});
    if(epoch!==authEpoch)return;
    googleClient=google.accounts.oauth2.initCodeClient({client_id:loginConfig.clientId,scope:'openid email profile',ux_mode:'popup',callback:async result=>{
      if(epoch!==authEpoch)return;
      if(result.error){loginLoading=false;renderAuth();message('Googleログインが完了しませんでした。もう一度お試しください。',true);return;}
      loginLoading=true;clearMessages();renderAuth();
      try{
        let preparation=await (loginPreparation||prepareLogin(loginTransport));
        if(epoch!==authEpoch)return;
        if(Date.now()-preparation.preparedAt>=90000)preparation=await prepareLogin(loginTransport);
        if(epoch!==authEpoch)return;
        let loginResult;
        try{loginResult=await loginTransport.login(result.code,preparation.state);}
        catch(error){
          if(error.code!=='AUTH_STATE'||epoch!==authEpoch)throw error;
          preparation=await prepareLogin(loginTransport);
          if(epoch!==authEpoch)return;
          loginResult=await loginTransport.login(result.code,preparation.state);
        }
        if(epoch!==authEpoch)return;
        if(storedIdentity(loginConfig)!==loginExpectedSession){await followStoredSession();return;}
        sessionRole=loginResult.role||'editor';restoreRetry=false;connectionRetry=false;
        const savedResult=saveSession(loginConfig,loginResult);rememberSession(loginResult,savedResult.saved);await loadSession();if(epoch===authEpoch)sessionSaveNotice(savedResult);
      }
      catch(error){if(epoch!==authEpoch)return;const current=storedIdentity(loginConfig);if((current&&current!==(activeSession?.session||loginExpectedSession))||(activeSessionStored&&current!==activeSession?.session)){await followStoredSession();return;}if(authFailure(error)){clearSession();clearSnapshot();rememberSession(null);}else restoreRetry=!!readSession(loginConfig);connectionRetry=error.code==='CONNECTION';message(error.message||'ログインできませんでした。',true);}
      finally{if(epoch===authEpoch){loginLoading=false;if(!state)renderAuth();}}
    },error_callback:()=>{if(epoch!==authEpoch)return;loginLoading=false;loginPreparation=null;renderAuth();message('ログイン画面が閉じられました。もう一度ログインできます。',true);}});
    renderAuth();
  }catch(error){if(epoch===authEpoch){message(error.message,true);renderAuth();}}
}
window.addEventListener('storage',event=>{
  if(event.key===null || event.key===SESSION_STORAGE_KEY){
    const current=config?storedIdentity(config):null;
    if(current!==activeSession?.session || !current)void followStoredSession();
  }
});
initUpdates({canUpdate:()=>!busy && !loginLoading && !pendingCommand});
await initializeConfig();
