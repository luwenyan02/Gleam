/**
 * 拾光 · 应用入口
 * 初始化顺序：注入图标 → 打开 DB + seed → scheduler 补跑 → 挂载外壳（默认进首页）。
 */
import './styles/tokens.css';
import './styles/base.css';
import { injectIcons } from './assets/icons';
import { db } from './core/db';
import { esc } from './core/esc';
import { seedIfNeeded } from './core/seed';
import { initTheme } from './core/theme';
import { startScheduler } from './core/scheduler';
import { initNotifications } from './core/notify';
import { mountShell } from './features/shell/shell';
import { registerLazyPage, registerLazySubpage } from './features/shell/router';
import { showToast } from './features/shell/toast';
import { registerAccountPage } from './features/account/account';
import { initEntry } from './features/entry/entrySheet';
import { initHome } from './features/home/home';
import { initDetail } from './features/detail/detail';
import { initMine } from './features/mine/mine';
import { initReimburse } from './features/reimburse/reimburse';
import { initTagMerchant } from './features/tagmerchant/tagmerchant';
import { initLife } from './features/life/life';
import { initSearch } from './features/search/search';
import { initShareListener } from './features/ai-inbox/shareListener';
import { initNativeEntry } from './features/entry/nativeEntry';
import { initNativeWidget } from './features/entry/nativeWidget';
import { initAiInbox } from './features/ai-inbox/aiInbox';
import { enforceAppLock } from './features/settings/lock';
import { migrateLegacySecrets } from './core/secretStore';
import { registerWebPwa } from './core/registerWebPwa';

registerWebPwa();

async function bootstrap(): Promise<void> {
  injectIcons();
  await db.open();
  await seedIfNeeded();
  const secretMigration = await migrateLegacySecrets();
  // 主题模式：尽早按设置应用（冷启动闪白由 index.html 主题初始化脚本先行处理）
  initTheme();
  // [M3] 应用锁：开启 PIN 时先解锁再补跑/挂载
  await enforceAppLock();
  const { booked } = await startScheduler();
  // [R07] 本地通知：消费调度结果重排未来 7 天提醒（Web 端 no-op）
  initNotifications();
  mountShell(document.getElementById('app')!);
  registerAccountPage();
  registerLazyPage('page-report', () => import('./features/report/report').then((m) => m.registerReportPage()));
  initEntry();
  initHome();
  initDetail();
  initMine();
  initReimburse();
  initTagMerchant();
  initLife();
  initSearch();
  initAiInbox();
  registerLazySubpage('sp-budget', '预算中心', () => import('./features/budget/budget').then((m) => m.initBudget()));
  registerLazySubpage('sp-credit', '信用卡账单', () => import('./features/credit/credit').then((m) => m.initCredit()));
  registerLazySubpage('sp-recurring', '周期账', () => import('./features/recurring/recurring').then((m) => m.initRecurring()));
  registerLazySubpage('sp-calendar', '日历账单', () => import('./features/calendar/calendar').then((m) => m.initCalendar()));
  registerLazySubpage('sp-loan', '应收应付', () => import('./features/loan/loan').then((m) => m.initLoan()));
  registerLazySubpage('sp-categories', '分类管理', () => import('./features/category/category').then((m) => m.initCategoryManager()));
  registerLazySubpage('sp-trash', '回收站', () => import('./features/trash/trash').then((m) => m.initTrash()));
  registerLazySubpage('sp-home-custom', '首页布局', () => import('./features/homeedit/homeedit').then((m) => m.initHomeEdit()));
  registerLazySubpage('sp-backup', '备份与恢复', () => import('./features/backup/backup').then((m) => m.initBackup()));
  registerLazySubpage('sp-import', '导入账单', () => import('./features/import/import').then((m) => m.initImport()));
  registerLazySubpage('sp-settings', '设置', () => import('./features/settings/settings').then((m) => m.initSettings()));
  registerLazySubpage('sp-ai-settings', 'AI 配置', () => import('./features/settings/aiSettings').then((m) => m.initAiSettings()));
  registerLazySubpage('sp-memory', '个人记忆', () => import('./features/life/personalMemoryPage').then((m) => m.initPersonalMemoryPage()));
  registerLazySubpage('sp-template-manage', '速记模板', () => import('./features/template/template').then((m) => m.initTemplateManage()));
  // 解锁与界面就绪后消费原生插件缓冲的分享，直接进入 AI 记账识别。
  initShareListener();
  void initNativeEntry().catch(error => console.warn('[entry] 原生快捷入口初始化失败', error));
  initNativeWidget();
  if (secretMigration.failed.length) showToast('部分旧凭据未能迁移，请在设置中重新输入', 3600);
  if (booked > 0) showToast(`周期账已自动入账 ${booked} 笔`);
}

bootstrap().catch((err) => {
  console.error('[main] 启动失败:', err);
  document.getElementById('app')!.innerHTML =
    `<p style="padding:40px 24px;text-align:center;color:#8A7A6A">启动失败，请刷新重试<br><small>${esc(String(err))}</small></p>`;
});
