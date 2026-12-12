import React, { useEffect, useState } from 'react';
import { AppState, Button, Linking, Platform, ScrollView, StyleSheet, Text, TextInput, Vibration, View } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { organization, call } from './api.mjs';
import manifest from './app.json';

const sessionKey = 'smarttech.session.v2';
// Trusted-device token: kept across logouts so that a brute-force attack on the account cannot lock this device out.
const deviceKey = 'smarttech.device.v1';
const MFA_SETUP_MESSAGE = 'Для вашей роли обязательна двухфакторная аутентификация. Настройте 2FA в веб-версии системы, затем войдите в приложение снова.';
const secureOpts = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

async function loadDeviceToken() {
  try { return (await SecureStore.getItemAsync(deviceKey)) || undefined; } catch { return undefined; }
}

async function storeDeviceToken(token) {
  if (typeof token === 'string' && token) await SecureStore.setItemAsync(deviceKey, token, secureOpts);
}
const statuses = { todo: 'К выполнению', progress: 'В работе', review: 'На проверке', done: 'Готово' };

function fmtBytes(b) {
  const n = Number(b || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(2)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

export default function App() {
  const [address, setAddress] = useState(process.env.EXPO_PUBLIC_APP_URL || 'https://bebest.am');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [mfaChallengeId, setMfaChallengeId] = useState(null);
  const [mfaCode, setMfaCode] = useState('');
  const [session, setSession] = useState(null);
  const [data, setData] = useState(null);
  const [fileState, setFileState] = useState(null);
  const [notifData, setNotifData] = useState({ notifications: [], unreadCount: 0, preferences: { enabled: true, notifyAssigned: true, notifyUpdated: true } });
  const [lastSeenNotifId, setLastSeenNotifId] = useState(0);
  const [liveNotifAlert, setLiveNotifAlert] = useState(null);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [uploadPct, setUploadPct] = useState(null);
  const [policy, setPolicy] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('Задачи');

  async function saveSession(next) {
    await SecureStore.setItemAsync(sessionKey, JSON.stringify(next), {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
    setSession(next);
  }

  async function clear() {
    await SecureStore.deleteItemAsync(sessionKey);
    setSession(null);
    setData(null);
    setFileState(null);
    setNotifData({ notifications: [], unreadCount: 0, preferences: { enabled: true, notifyAssigned: true, notifyUpdated: true } });
    setLiveNotifAlert(null);
    setMfaChallengeId(null);
    setMfaCode('');
  }

  async function authedCall(s, route, opts = {}) {
    try {
      return await call(s.origin, route, { ...opts, token: s.accessToken });
    } catch (e) {
      if (e.status === 401 && s.refreshToken) {
        const rotated = await call(s.origin, 'auth/refresh', {
          method: 'POST',
          body: { refreshToken: s.refreshToken },
        });
        const updated = {
          origin: s.origin,
          accessToken: rotated.accessToken,
          refreshToken: rotated.refreshToken,
        };
        await saveSession(updated);
        return call(s.origin, route, { ...opts, token: updated.accessToken });
      }
      throw e;
    }
  }

  function uploadTextFileWithProgress(s, filename, text) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${s.origin}/api/v1/files/upload`);
      xhr.setRequestHeader('Authorization', `Bearer ${s.accessToken}`);
      xhr.setRequestHeader('X-Requested-With', 'fetch');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-File-Name', encodeURIComponent(filename));
      xhr.upload.onprogress = ev => {
        if (ev.lengthComputable) {
          setUploadPct(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onload = () => {
        setUploadPct(null);
        let parsed = null;
        try { parsed = JSON.parse(xhr.responseText); } catch { /* ignore */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(parsed);
        else reject(Object.assign(new Error(parsed?.error || 'Ошибка загрузки'), { status: xhr.status }));
      };
      xhr.onerror = () => {
        setUploadPct(null);
        reject(new Error('Ошибка сети при передаче файла'));
      };
      xhr.send(text);
    });
  }

  async function act(fn) {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      if (e.code === 'MFA_SETUP_REQUIRED') {
        setError(MFA_SETUP_MESSAGE);
        await clear();
        return;
      }
      setError(e.message);
      if (e.status === 401) await clear();
    } finally {
      setBusy(false);
    }
  }

  async function versions(origin) {
    const result = await call(origin, 'mobile/version?platform=' + Platform.OS + '&version=' + manifest.expo.version);
    setPolicy(result);
    return result;
  }

  async function refresh(s, { silent = false } = {}) {
    const current = await versions(s.origin);
    if (!current.required) {
      const [st, fsData, nfData] = await Promise.all([
        authedCall(s, 'state'),
        authedCall(s, 'files'),
        authedCall(s, 'notifications?limit=30').catch(() => null),
      ]);
      setData(st);
      setFileState(fsData);
      if (nfData) {
        const list = nfData.notifications || [];
        const maxId = list.reduce((mx, n) => Math.max(mx, Number(n.id || 0)), 0);
        if (silent && nfData.preferences?.enabled && lastSeenNotifId > 0) {
          const fresh = list.find(n => !n.readAt && Number(n.id) > lastSeenNotifId);
          if (fresh) {
            Vibration.vibrate([0, 220, 100, 220]);
            setLiveNotifAlert(fresh);
          }
        }
        if (maxId > lastSeenNotifId) setLastSeenNotifId(maxId);
        setNotifData(nfData);
      }
    }
  }

  useEffect(() => {
    act(async () => {
      const saved = await SecureStore.getItemAsync(sessionKey);
      if (saved) {
        const s = JSON.parse(saved);
        setAddress(s.origin);
        setSession(s);
        await refresh(s);
      }
    });
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener('change', state => {
      if (state === 'active' && session) act(() => refresh(session, { silent: true }));
    });
    const timer = session
      ? setInterval(() => {
          authedCall(session, 'notifications?limit=30').then(nfData => {
            if (!nfData) return;
            const list = nfData.notifications || [];
            const maxId = list.reduce((mx, n) => Math.max(mx, Number(n.id || 0)), 0);
            if (nfData.preferences?.enabled && lastSeenNotifId > 0) {
              const fresh = list.find(n => !n.readAt && Number(n.id) > lastSeenNotifId);
              if (fresh) {
                Vibration.vibrate([0, 220, 100, 220]);
                setLiveNotifAlert(fresh);
              }
            }
            if (maxId > lastSeenNotifId) setLastSeenNotifId(maxId);
            setNotifData(nfData);
          }).catch(() => {});
        }, 15000)
      : null;
    return () => {
      sub.remove();
      if (timer) clearInterval(timer);
    };
  }, [session, lastSeenNotifId]);

  async function finishLogin(origin, res) {
    setPassword('');
    await storeDeviceToken(res.deviceToken);
    if (res.mfaSetupRequired || !res.refreshToken) {
      // A restricted (MFA enrolment) session is not stored: the app has no enrolment screen and the session cannot be refreshed.
      throw Object.assign(new Error(MFA_SETUP_MESSAGE), { code: 'MFA_SETUP_REQUIRED' });
    }
    const s = { origin, accessToken: res.accessToken, refreshToken: res.refreshToken };
    await saveSession(s);
    await refresh(s);
  }

  async function login() {
    const origin = organization(address);
    if ((await versions(origin)).required) return;
    const deviceToken = await loadDeviceToken();

    if (mfaChallengeId) {
      const clean = mfaCode.trim();
      const body = /^\d{6}$/.test(clean)
        ? { challengeId: mfaChallengeId, code: clean, deviceToken }
        : { challengeId: mfaChallengeId, recoveryCode: clean, deviceToken };
      const res = await call(origin, 'auth/mfa/verify', { method: 'POST', body });
      setMfaChallengeId(null);
      setMfaCode('');
      await finishLogin(origin, res);
      return;
    }

    const res = await call(origin, 'login', { method: 'POST', body: { email, password, clientType: 'mobile', deviceToken } });
    if (res.mfaRequired) {
      setMfaChallengeId(res.challengeId);
      return;
    }
    await finishLogin(origin, res);
  }

  const button = (label, fn, key = label) => <Button key={key} title={label} disabled={busy} onPress={() => act(fn)} />;
  const entry = (title, detail, child, key) => (
    <View key={key} style={styles.row}>
      <Text style={styles.title}>{title}</Text>
      <Text>{detail}</Text>
      {child}
    </View>
  );

  return (
    <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
      <Text style={styles.heading}>Smart Tech PM</Text>
      {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
      {policy?.updateAvailable && (
        <View style={styles.row}>
          <Text>{policy.required ? 'Для продолжения обновите приложение' : 'Доступна новая версия'} · {policy.latest}</Text>
          {(policy.storeUrl || policy.downloadUrl) ? button('Скачать обновление', () => Linking.openURL(policy.storeUrl || (policy.downloadUrl.startsWith('/') ? `${organization(address)}${policy.downloadUrl}` : policy.downloadUrl))) : <Text>Ссылка на магазин пока не опубликована.</Text>}
        </View>
      )}
      {!session ? (
        <>
          <Text>HTTPS-адрес организации</Text>
          <TextInput style={styles.input} autoCapitalize="none" keyboardType="url" placeholder="https://bebest.am" value={address} onChangeText={v => { setAddress(v); setPolicy(null); }} />
          <Text>Email</Text>
          <TextInput style={styles.input} autoCapitalize="none" keyboardType="email-address" value={email} onChangeText={setEmail} />
          <Text>Пароль</Text>
          <TextInput style={styles.input} secureTextEntry value={password} onChangeText={setPassword} />
          {!!mfaChallengeId && (
            <>
              <Text>Код 2FA (TOTP или резервный код)</Text>
              <TextInput style={styles.input} autoCapitalize="none" value={mfaCode} onChangeText={setMfaCode} />
            </>
          )}
          {button(mfaChallengeId ? 'Подтвердить 2FA' : 'Войти', login)}
        </>
      ) : (
        <>
          <Text>{data?.me.name}</Text>
          {button('Обновить', () => refresh(session))}
          {!!liveNotifAlert && (
            <View style={[styles.row, styles.alertBox]}>
              <Text style={styles.title}>🔔 {liveNotifAlert.title}</Text>
              {!!liveNotifAlert.body && <Text>{liveNotifAlert.body}</Text>}
              <View style={styles.tabs}>
                {button('К задачам', async () => {
                  await authedCall(session, 'notifications/read', { method: 'POST', body: { id: liveNotifAlert.id } }).catch(() => {});
                  setLiveNotifAlert(null);
                  setTab('Задачи');
                  await refresh(session);
                }, 'alert-open')}
                {button('ОК', () => setLiveNotifAlert(null), 'alert-dismiss')}
              </View>
            </View>
          )}
          {data && !policy?.required && (
            <>
              <View style={styles.row}>
                <Text style={styles.title}>Уведомления о задачах: {notifData.preferences?.enabled ? 'Включены' : 'Выключены'}</Text>
                <Text>Непрочитанных уведомлений: {Number(notifData.unreadCount || 0)}</Text>
                <View style={styles.tabs}>
                  {button(
                    notifData.preferences?.enabled ? 'Выключить уведомления' : '🔔 Включить уведомления о задачах',
                    async () => {
                      const nextEnabled = !notifData.preferences?.enabled;
                      const res = await authedCall(session, 'notifications/preferences', {
                        method: 'PUT',
                        body: { enabled: nextEnabled, notifyAssigned: true, notifyUpdated: true, mobilePlatform: Platform.OS },
                      });
                      setNotifData(prev => ({ ...prev, preferences: res.preferences }));
                      if (nextEnabled) await refresh(session);
                    },
                    'toggle-notif'
                  )}
                </View>
              </View>
              <View style={styles.tabs}>
                {['Задачи', 'Уведомления', 'Файлы', 'Проекты', 'Команда'].map(name => (
                  <Button
                    key={name}
                    title={name === 'Уведомления' && notifData.unreadCount ? `Уведомления (${notifData.unreadCount})` : name}
                    disabled={name === tab}
                    onPress={() => setTab(name)}
                  />
                ))}
              </View>
              {['Задачи', 'Проекты', 'Файлы'].includes(tab) && button(
                ({ hy: 'Բացել վեբ տարբերակում', en: 'Open in web app', ru: 'Открыть в веб-приложении' })[data.me.preferredLanguage] || 'Открыть в веб-приложении',
                () => Linking.openURL(session.origin + '/#' + ({ 'Задачи': 'board', 'Проекты': 'projects', 'Файлы': 'files' })[tab]),
                'web-workspace'
              )}
              {tab === 'Задачи' && data.tasks.map(t => {
                const editable = ['super_admin', 'admin', 'manager'].includes(data.me.access)
                  || t.assigneeId === data.me.id
                  || t.createdBy === data.me.id
                  || t.managerId === data.me.id
                  || t.directorId === data.me.id
                  || t.coassignees.includes(data.me.id);
                const stageNames = {
                  none: null,
                  manager_review: 'У менеджера',
                  director_review: 'У директора',
                  approved: 'Утверждено',
                  rejected: 'На доработке',
                };
                const stLbl = stageNames[t.approvalStage];
                const isMgr = ['super_admin', 'admin', 'manager'].includes(data.me.access) || t.managerId === data.me.id;
                const isDir = ['super_admin', 'admin'].includes(data.me.access);
                const sub = [
                  t.workflowType === 'ticket' ? `#TK-${t.id}` : null,
                  data.projects.find(p => p.id === t.projectId)?.name,
                  statuses[t.status],
                  stLbl,
                  t.checklistTotal ? `☑ ${t.checklistDone || 0}/${t.checklistTotal}` : null,
                  t.due,
                ].filter(Boolean).join(' · ');
                return entry(
                  t.title,
                  sub,
                  editable && (
                    <View style={styles.tabs}>
                      {(t.approvalStage === 'none' || !t.approvalStage || t.approvalStage === 'rejected') && button('Менеджеру', async () => {
                        await authedCall(session, 'tasks/' + t.id + '/approval', { method: 'POST', body: { action: 'submit_manager' } });
                        await refresh(session);
                      }, `sub-${t.id}`)}
                      {t.approvalStage === 'manager_review' && isMgr && button('Директору →', async () => {
                        await authedCall(session, 'tasks/' + t.id + '/approval', { method: 'POST', body: { action: 'manager_approve' } });
                        await refresh(session);
                      }, `map-${t.id}`)}
                      {(t.approvalStage === 'director_review' || (t.approvalStage === 'manager_review' && isDir)) && isDir && button('Утвердить ✓', async () => {
                        await authedCall(session, 'tasks/' + t.id + '/approval', { method: 'POST', body: { action: 'director_approve', markDone: true } });
                        await refresh(session);
                      }, `dap-${t.id}`)}
                      {Object.keys(statuses).filter(k => k !== t.status).map(k => button(statuses[k], async () => {
                        await authedCall(session, 'tasks/' + t.id, { method: 'PUT', body: { status: k } });
                        await refresh(session);
                      }, k))}
                    </View>
                  ),
                  t.id
                );
              })}
              {tab === 'Файлы' && fileState && (
                <>
                  <View style={styles.row}>
                    <Text style={styles.title}>Квота хранилища</Text>
                    <Text>Использовано: {fmtBytes(fileState.quota.usedBytes)} / {fmtBytes(fileState.quota.maxStorageBytes)} ({fileState.quota.usedPct}%)</Text>
                    <Text>Свободно: {fmtBytes(fileState.quota.freeBytes)}</Text>
                  </View>
                  <View style={styles.row}>
                    <Text style={styles.title}>Передать текстовый файл</Text>
                    <TextInput style={styles.input} placeholder="Имя файла (напр. note.txt)" value={noteTitle} onChangeText={setNoteTitle} />
                    <TextInput style={styles.input} placeholder="Содержимое файла" value={noteBody} onChangeText={setNoteBody} multiline />
                    {uploadPct !== null && <Text>Загрузка: {uploadPct}%</Text>}
                    {button('Отправить файл', async () => {
                      const fname = (noteTitle.trim() || 'mobile-note.txt').replace(/\.txt$/i, '') + '.txt';
                      await uploadTextFileWithProgress(session, fname, noteBody || 'SmartTech PM Mobile File');
                      setNoteTitle('');
                      setNoteBody('');
                      await refresh(session);
                    }, 'upload-txt')}
                  </View>
                  {fileState.files.map(f => entry(
                    f.originalName,
                    `${fmtBytes(f.sizeBytes)} · ${f.createdAt}`,
                    <View style={styles.tabs}>
                      {button('В корзину', async () => {
                        await authedCall(session, 'files/' + f.id, { method: 'DELETE' });
                        await refresh(session);
                      }, 'del-' + f.id)}
                    </View>,
                    'own-' + f.id
                  ))}
                  {fileState.sharedWithMe.map(f => entry(
                    `[Получен] ${f.originalName}`,
                    `${fmtBytes(f.sizeBytes)} · от ${f.ownerName}`,
                    null,
                    'sh-' + f.id
                  ))}
                </>
              )}
              {tab === 'Уведомления' && (
                <>
                  <View style={styles.tabs}>
                    {button('Отметить все прочитанными', async () => {
                      await authedCall(session, 'notifications/read-all', { method: 'POST', body: {} });
                      await refresh(session);
                    }, 'read-all-notif')}
                  </View>
                  {(notifData.notifications || []).length
                    ? notifData.notifications.map(n => entry(
                        `${n.readAt ? '' : '● '}${n.title}`,
                        [n.body, n.createdAt].filter(Boolean).join(' · '),
                        <View style={styles.tabs}>
                          {!n.readAt && button('Прочитано', async () => {
                            await authedCall(session, 'notifications/read', { method: 'POST', body: { id: n.id } });
                            await refresh(session);
                          }, 'read-' + n.id)}
                          {!!n.taskId && button('Открыть задачи', () => setTab('Задачи'), 'open-t-' + n.id)}
                        </View>,
                        'nf-' + n.id
                      ))
                    : <Text>Пока нет новых уведомлений о задачах</Text>}
                </>
              )}
              {tab === 'Проекты' && data.projects.map(p => entry(p.name, [p.client, p.deadline].filter(Boolean).join(' · '), null, p.id))}
              {tab === 'Команда' && data.users.filter(u => u.active).map(u => entry(u.name, [u.title, u.email].filter(Boolean).join(' · '), null, u.id))}
            </>
          )}
          {button('Выйти', async () => {
            try { await authedCall(session, 'logout', { method: 'POST' }); }
            finally { await clear(); setPolicy(null); }
          })}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { paddingHorizontal: 20, paddingTop: 60, paddingBottom: 42, gap: 12 },
  heading: { fontSize: 28, fontWeight: '700' },
  title: { fontSize: 17, fontWeight: '600' },
  row: { borderTopWidth: 1, borderColor: '#bdc7d1', paddingVertical: 12, gap: 5 },
  input: { borderWidth: 1, borderColor: '#8997a5', padding: 10, borderRadius: 5 },
  error: { color: '#a32323' },
  alertBox: { backgroundColor: '#eaf1ff', borderColor: '#2563eb', borderWidth: 1, paddingHorizontal: 10, borderRadius: 8 },
  tabs: { flexDirection: 'row', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 },
});
