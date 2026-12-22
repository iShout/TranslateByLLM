import { useEffect, useState, type FormEvent } from 'react';
import { browser } from 'wxt/browser';
import {
  MODEL_PROVIDERS,
  getModelBaseUrl,
  getModelHostPermission,
  getModelProvider,
} from '../../shared/contracts/providers';
import {
  modelConfigurationSchema,
  type SettingsSnapshot,
} from '../../shared/contracts/settings';
import { TARGET_LANGUAGES } from '../../ui/languages';
import { sendUiMessage } from '../../ui/messages';

interface Draft {
  provider: string;
  model: string;
  baseUrl: string;
  targetLanguage: string;
  autoTranslate: boolean;
}

function createDraft(snapshot: SettingsSnapshot): Draft {
  const savedModel = snapshot.settings.model;
  const provider = getModelProvider(savedModel?.provider ?? '') ?? MODEL_PROVIDERS[0];

  return {
    provider: provider.id,
    model: savedModel?.model ?? provider.models[0] ?? '',
    baseUrl: savedModel ? getModelBaseUrl(savedModel) : provider.baseUrl,
    targetLanguage: snapshot.settings.translation.targetLanguage,
    autoTranslate: snapshot.settings.autoTranslate,
  };
}

export default function App() {
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    let active = true;

    async function loadSettings() {
      try {
        const result = await sendUiMessage({ type: 'settings.get' });
        if (!active) return;
        if (!result.ok) {
          setFeedback({ type: 'error', text: result.error.message });
          return;
        }
        setSnapshot(result.data);
        setDraft(createDraft(result.data));
      } catch {
        if (active) setFeedback({ type: 'error', text: '无法读取设置，请刷新页面重试。' });
      }
    }

    void loadSettings();
    return () => { active = false; };
  }, []);

  if (!snapshot || !draft) {
    return (
      <main className="options-page">
        <h1>设置</h1>
        <p className={feedback ? 'feedback error' : 'hint'} role={feedback ? 'alert' : 'status'}>
          {feedback?.text ?? '正在读取设置…'}
        </p>
      </main>
    );
  }

  const provider = getModelProvider(draft.provider);
  const savedModel = snapshot.settings.model;
  const hasMatchingKey = snapshot.hasApiKey && savedModel?.provider === draft.provider
    && getModelBaseUrl(savedModel) === getModelBaseUrl(draft);

  function changeProvider(providerId: string) {
    const nextProvider = getModelProvider(providerId);
    if (!nextProvider) return;
    setDraft((current) => current && {
      ...current,
      provider: nextProvider.id,
      model: nextProvider.models[0] ?? '',
      baseUrl: nextProvider.baseUrl,
    });
    setApiKey('');
    setClearKey(false);
    setFeedback(null);
  }

  function updateDraft<K extends Exclude<keyof Draft, 'provider'>>(field: K, value: Draft[K]) {
    setDraft((current) => current && { ...current, [field]: value });
    setFeedback(null);
  }

  async function runAction(action: 'save' | 'test') {
    if (!draft || !snapshot) return;
    setFeedback(null);

    const model = modelConfigurationSchema.safeParse({
      provider: draft.provider,
      model: draft.model.trim(),
      baseUrl: draft.baseUrl.trim() || undefined,
    });

    if (!model.success) {
      setFeedback({ type: 'error', text: '请输入模型名称和有效的 Base URL。' });
      return;
    }

    const origin = getModelHostPermission(model.data);
    if (!origin) {
      setFeedback({ type: 'error', text: '远程模型接口须使用 HTTPS，本地模型可使用 HTTP。' });
      return;
    }

    setBusy(action);
    try {
      // 主机权限申请必须直接由用户点击或表单提交触发。
      const granted = await browser.permissions.request({ origins: [origin] });
      if (!granted) {
        setFeedback({ type: 'error', text: '未获得模型服务访问权限，请授权后重试。' });
        return;
      }

      if (action === 'test') {
        const result = await sendUiMessage({
          type: 'model.test',
          model: model.data,
          apiKey: apiKey.trim() || undefined,
        });
        setFeedback(result.ok
          ? { type: 'success', text: '模型连接成功。' }
          : { type: 'error', text: result.error.message });
        return;
      }

      const result = await sendUiMessage({
        type: 'settings.save',
        settings: {
          ...snapshot.settings,
          model: model.data,
          autoTranslate: draft.autoTranslate,
          translation: {
            ...snapshot.settings.translation,
            targetLanguage: draft.targetLanguage,
          },
        },
        apiKey: clearKey ? null : apiKey.trim() || undefined,
      });
      if (!result.ok) {
        setFeedback({ type: 'error', text: result.error.message });
        return;
      }

      setSnapshot(result.data);
      setDraft(createDraft(result.data));
      setApiKey('');
      setClearKey(false);
      setFeedback({ type: 'success', text: '设置已保存。' });
    } catch (error) {
      setFeedback({ type: 'error', text: error instanceof Error ? error.message : '操作失败，请重试。' });
    } finally {
      setBusy(null);
    }
  }

  function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void runAction('save');
  }

  return (
    <main className="options-page">
      <h1>设置</h1>
      <form onSubmit={saveSettings}>
        <fieldset disabled={busy !== null}>
          <div className="field">
            <label htmlFor="provider">模型服务商</label>
            <select id="provider" value={draft.provider} onChange={(event) => changeProvider(event.target.value)}>
              {MODEL_PROVIDERS.map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="model">模型名称</label>
            <input id="model" required list="model-suggestions" value={draft.model}
              onChange={(event) => updateDraft('model', event.target.value)} />
            <datalist id="model-suggestions">
              {provider?.models.map((name) => <option key={name} value={name} />)}
            </datalist>
          </div>

          <div className="field">
            <label htmlFor="base-url">Base URL</label>
            <input id="base-url" type="url" value={draft.baseUrl} placeholder={provider?.baseUrl || 'https://api.example.com/v1'}
              required={!provider?.baseUrl} onChange={(event) => updateDraft('baseUrl', event.target.value)} />
          </div>

          <div className="field">
            <label htmlFor="api-key">API Key{provider?.requiresApiKey === false ? '（可选）' : ''}</label>
            <input id="api-key" type="password" value={apiKey} autoComplete="new-password"
              placeholder={hasMatchingKey ? '已保存，留空保留' : '输入 API Key'} disabled={clearKey}
              onChange={(event) => { setApiKey(event.target.value); setFeedback(null); }} />
            <label className="checkbox-label">
              <input type="checkbox" checked={clearKey} onChange={(event) => {
                setClearKey(event.target.checked);
                if (event.target.checked) setApiKey('');
                setFeedback(null);
              }} />
              保存时清除当前服务的 API Key
            </label>
            <p className="hint">密钥保存在当前浏览器的本地扩展存储中（未加密），关闭浏览器后仍保留。勾选上方选项并保存可清除。</p>
          </div>

          <div className="field">
            <label htmlFor="target-language">目标语言</label>
            <select id="target-language" value={draft.targetLanguage}
              onChange={(event) => updateDraft('targetLanguage', event.target.value)}>
              {!TARGET_LANGUAGES.some((item) => item.value === draft.targetLanguage) && (
                <option value={draft.targetLanguage}>{draft.targetLanguage}</option>
              )}
              {TARGET_LANGUAGES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </div>

          <fieldset className="field">
            <legend>翻译行为</legend>
            <label className="checkbox-label">
              <input id="auto-translate" type="checkbox" checked={draft.autoTranslate}
                aria-describedby="auto-translate-hint"
                onChange={(event) => updateDraft('autoTranslate', event.target.checked)} />
              在同一网站内自动继续翻译
            </label>
            <p className="hint" id="auto-translate-hint">
              手动开始翻译后，仅在当前标签页内继续翻译同一网站的新页面。刷新页面、离开网站、停止翻译或恢复原文后，需重新手动启动。
            </p>
          </fieldset>

          <p className="hint">翻译时，网页文本会发送给你配置的模型服务。</p>
          <div className="actions">
            <button className="primary" type="submit">{busy === 'save' ? '保存中…' : '保存设置'}</button>
            <button type="button" disabled={clearKey} onClick={() => void runAction('test')}>
              {busy === 'test' ? '测试中…' : '测试连接'}
            </button>
          </div>
        </fieldset>
      </form>
      {feedback && <p className={'feedback ' + feedback.type} role={feedback.type === 'error' ? 'alert' : 'status'}>{feedback.text}</p>}
    </main>
  );
}
