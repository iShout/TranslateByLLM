import { useEffect, useState } from 'react';
import { browser } from 'wxt/browser';
import { getModelHostPermission, getModelProvider } from '../../shared/contracts/providers';
import type { SettingsSnapshot } from '../../shared/contracts/settings';
import type { TranslationStatus } from '../../shared/contracts/translation';
import { TARGET_LANGUAGES } from '../../ui/languages';
import { sendUiMessage } from '../../ui/messages';

type TranslationAction = 'translation.start' | 'translation.cancel' | 'translation.restore';

const STATUS_LABELS: Record<TranslationStatus['state'], string> = {
  idle: '等待翻译',
  starting: '正在准备翻译…',
  translating: '正在翻译…',
  translated: '当前内容已翻译',
  cancelled: '翻译已停止',
  failed: '翻译失败',
};

export default function App() {
  const [tabId, setTabId] = useState<number | null>(null);
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null);
  const [status, setStatus] = useState<TranslationStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [action, setAction] = useState<TranslationAction | null>(null);
  const [actionError, setActionError] = useState('');
  const [statusError, setStatusError] = useState('');

  useEffect(() => {
    let active = true;

    async function initialize() {
      try {
        const [tabs, settingsResult] = await Promise.all([
          browser.tabs.query({ active: true, currentWindow: true }),
          sendUiMessage({ type: 'settings.get' }),
        ]);
        if (!active) return;
        setTabId(tabs[0]?.id ?? null);
        if (settingsResult.ok) {
          setSnapshot(settingsResult.data);
        } else {
          setActionError(settingsResult.error.message);
        }
      } catch {
        if (active) setActionError('无法读取扩展状态，请重新打开弹窗。');
      } finally {
        if (active) setLoading(false);
      }
    }

    void initialize();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (tabId === null || action) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function pollStatus() {
      try {
        const result = await sendUiMessage({ type: 'translation.status', tabId: tabId! });
        if (!active) return;
        if (result.ok) {
          setStatus(result.data);
          setStatusError('');
        } else {
          setStatusError(result.error.message);
        }
      } catch {
        if (active) setStatusError('无法获取网页翻译状态。');
      } finally {
        if (active) timer = setTimeout(pollStatus, 1000);
      }
    }

    void pollStatus();
    return () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [tabId, action]);

  async function openSettings() {
    try {
      await browser.runtime.openOptionsPage();
    } catch {
      setActionError('无法打开设置页面，请重试。');
    }
  }

  async function controlTranslation(type: TranslationAction) {
    if (tabId === null) return;
    setAction(type);
    setActionError('');
    try {
      const result = await sendUiMessage({ type, tabId });
      if (result.ok) {
        setStatus(result.data);
        setStatusError('');
      } else {
        setActionError(result.error.message);
      }
    } catch {
      setActionError('操作失败，请重试。');
    } finally {
      setAction(null);
    }
  }

  const model = snapshot?.settings.model;
  const provider = model ? getModelProvider(model.provider) : undefined;
  const invalidEndpoint = model && !getModelHostPermission(model);
  const needsConfiguration = !model || invalidEndpoint || (provider?.requiresApiKey !== false && !snapshot?.hasApiKey);
  const currentLanguage = snapshot?.settings.translation.targetLanguage;
  const languageLabel = TARGET_LANGUAGES.find((item) => item.value === currentLanguage)?.label ?? currentLanguage;
  const translating = status?.state === 'starting' || status?.state === 'translating';
  const canRestore = status?.state === 'translated' || status?.state === 'cancelled' || status?.state === 'failed';
  const progress = status?.progress;
  const error = actionError || statusError || status?.error?.message;

  return (
    <main className="popup-page">
      <header className="popup-header">
        <h1>AI 网页翻译</h1>
        <button className="text-button" type="button" onClick={openSettings}>设置</button>
      </header>

      {loading ? (
        <p className="hint" role="status">正在读取状态…</p>
      ) : (
        <>
          {needsConfiguration ? (
            <p className="hint">{invalidEndpoint ? '远程模型接口须使用 HTTPS，请修改设置。' : model ? '请在设置中填写当前模型的 API Key。' : '请先在设置中配置翻译模型。'}</p>
          ) : (
            <p className="hint model-summary">{model.model} · {languageLabel}</p>
          )}
          {tabId === null ? (
            <p className="hint">没有可用的当前标签页。</p>
          ) : (
            <section className="translation-status" aria-live="polite">
              <p className="status-label">
                {status ? STATUS_LABELS[status.state] : statusError ? '状态读取失败' : '正在读取网页状态…'}
              </p>
              {status?.state === 'translated' && <p className="hint">新增的网页内容会自动翻译。</p>}
              {progress && progress.total > 0 && (
                <>
                  <progress aria-label="翻译进度" max={progress.total}
                    value={Math.min(progress.total, progress.translated + progress.failed)} />
                  <p className="hint">
                    已翻译 {progress.translated} / {progress.total} 个区块
                    {progress.failed > 0 && `，${progress.failed} 个失败`}
                  </p>
                </>
              )}
            </section>
          )}

          <div className="actions popup-actions">
            {translating ? (
              <>
                <button type="button" disabled={action !== null}
                  onClick={() => void controlTranslation('translation.cancel')}>
                  {action === 'translation.cancel' ? '取消中…' : '取消翻译'}
                </button>
                <button type="button" disabled={action !== null}
                  onClick={() => void controlTranslation('translation.restore')}>恢复原文</button>
              </>
            ) : canRestore ? (
              <>
                {status?.state === 'translated' && (
                  <button type="button" disabled={action !== null}
                    onClick={() => void controlTranslation('translation.cancel')}>
                    {action === 'translation.cancel' ? '停止中…' : '停止自动翻译'}
                  </button>
                )}
                <button className="primary" type="button" disabled={action !== null}
                  onClick={() => void controlTranslation('translation.restore')}>
                  {action === 'translation.restore' ? '恢复中…' : '恢复原文'}
                </button>
              </>
            ) : needsConfiguration ? (
              <button className="primary" type="button" onClick={openSettings}>前往设置</button>
            ) : (
              <button className="primary" type="button" disabled={tabId === null || !status || action !== null}
                onClick={() => void controlTranslation('translation.start')}>
                {action === 'translation.start' ? '启动中…' : '翻译网页'}
              </button>
            )}
          </div>
        </>
      )}
      {error && <p className="feedback error" role="alert">{error}</p>}
    </main>
  );
}
