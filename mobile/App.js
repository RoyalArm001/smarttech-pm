import React, { useEffect, useState } from 'react';
import { AppState, Button, Linking, Platform, ScrollView, StyleSheet, Text, TextInput, Vibration, View } from 'react-native';
import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import { organization, call } from './api.mjs';
import manifest from './app.json';
import { MOBILE_LANGUAGES, normalizeMobileLang, tMobile } from './i18n.mjs';

const sessionKey = 'smarttech.session.v2';
// Trusted-device token: kept across logouts so that a brute-force attack on the account cannot lock this device out.
const deviceKey = 'smarttech.device.v1';
const langKey = 'smarttech.lang.v1';
const secureOpts = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
  }),
});

async function loadDeviceToken() {
  try { return (await SecureStore.getItemAsync(deviceKey)) || undefined; } catch { return undefined; }
}

async function storeDeviceToken(token) {
  if (typeof token === 'string' && token) await SecureStore.setItemAsync(deviceKey, token, secureOpts);
}

async function registerNativePushTokenAsync({ prompt = true } = {}) {
  try {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('smarttech-tasks', {
        name: 'Smart Tech PM Tasks',
        importance: Notifications.AndroidImportance.HIGH,
        vibrationPattern: [0, 250, 150, 250],
        lightColor: '#2563eb',
      }).catch(() => {});
    }
    const perm = await Notifications.getPermissionsAsync();
    let finalStatus = perm.status;
    if (finalStatus !== 'granted' && prompt) {
      const req = await Notifications.requestPermissionsAsync();
      finalStatus = req.status;
    }
    if (finalStatus !== 'granted') {
      return { ok: false, reason: 'denied', token: null };
    }
    const projectId = Constants?.expoConfig?.extra?.eas?.projectId || Constants?.easConfig?.projectId;
    const tokenRes = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
    const token = tokenRes?.data || null;
    if (!token) return { ok: false, reason: 'unavailable', token: null };
    return { ok: true, token, platform: Platform.OS === 'ios' ? 'ios' : 'android' };
  } catch {
    return { ok: false, reason: 'unavailable', token: null };
  }
}

function fmtBytes(b) {
  const n = Number(b || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(2)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

const TAB_KEYS = ['tasks', 'notifications', 'files', 'projects', 'team'];
const STATUS_KEYS = ['todo', 'progress', 'review', 'done', 'cancelled'];

export default function App() {
  const [address, setAddress] = useState(process.env.EXPO_PUBLIC_APP_URL || 'https://bebest.am');
  const [lang, setLang] = useState('hy');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [mfaChallengeId, setMfaChallengeId] = useState(null);
  const [mfaCode, setMfaCode] = useState('');
  const [session, setSession] = useState(null);
  const [data, setData] = useState(null);
  const [fileState, setFileState] = useState(null);
  const [notifData, setNotifData] = useState({ notifications: [], unreadCount: 0, preferences: { enabled: true, notifyAssigned: true, notifyUpdated: true } });
  const [pushRegStatus, setPushRegStatus] = useState('');
  const [pushTestMsg, setPushTestMsg] = useState('');
  const [lastSeenNotifId, setLastSeenNotifId] = useState(0);
  const [liveNotifAlert, setLiveNotifAlert] = useState(null);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [uploadPct, setUploadPct] = useState(null);
  const [policy, setPolicy] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('tasks');

  const tr = key => tMobile(lang, key);

  async function selectLanguage(nextLang) {
    const clean = normalizeMobileLang(nextLang);
    setLang(clean);
    await SecureStore.setItemAsync(langKey, clean, secureOpts).catch(() => {});
  }

  async function saveSession(next) {
    await SecureStore.setItemAsync(sessionKey, JSON.stringify(next), secureOpts);
    setSession(next);
  }

  async function clear() {
    await SecureStore.deleteItemAsync(sessionKey);
    setSession(null);
    setData(null);
    setFileState(null);
    setPushRegStatus('');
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

  async function syncNativePushRegistration(s, { prompt = false } = {}) {
    if (!s || Platform.OS === 'web') return;
    const reg = await registerNativePushTokenAsync({ prompt });
    if (reg.ok && reg.token) {
      await authedCall(s, 'push/mobile/register', {
        method: 'POST',
        body: { token: reg.token, platform: reg.platform, enabled: true },
      }).catch(() => {});
      setPushRegStatus('registered');
    } else if (reg.reason === 'denied') {
      setPushRegStatus('denied');
    } else {
      setPushRegStatus('unavailable');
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
        else reject(Object.assign(new Error(parsed?.error || tr('uploadErr')), { status: xhr.status }));
      };
      xhr.onerror = () => {
        setUploadPct(null);
        reject(new Error(tr('networkErr')));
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
        setError(tr('mfaRequiredSetup'));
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
      if (st?.me?.preferredLanguage && MOBILE_LANGUAGES.includes(normalizeMobileLang(st.me.preferredLanguage))) {
        const stored = await SecureStore.getItemAsync(langKey).catch(() => null);
        if (!stored) setLang(normalizeMobileLang(st.me.preferredLanguage));
      }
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
        if (nfData.preferences?.enabled && !nfData.preferences?.mobilePushToken) {
          syncNativePushRegistration(s, { prompt: false }).catch(() => {});
        } else if (nfData.preferences?.mobilePushToken) {
          setPushRegStatus('registered');
        }
      }
    }
  }

  useEffect(() => {
    act(async () => {
      const savedLang = await SecureStore.getItemAsync(langKey).catch(() => null);
      if (savedLang) setLang(normalizeMobileLang(savedLang));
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
    const recvSub = Notifications.addNotificationReceivedListener(() => {
      if (session) refresh(session, { silent: true }).catch(() => {});
    });
    const respSub = Notifications.addNotificationResponseReceivedListener(resp => {
      const payload = resp?.notification?.request?.content?.data || {};
      if (session) {
        if (payload.notificationId) {
          authedCall(session, 'notifications/read', { method: 'POST', body: { id: payload.notificationId } }).catch(() => {});
        }
        setTab(payload.taskId ? 'tasks' : 'notifications');
        refresh(session, { silent: false }).catch(() => {});
      }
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
      recvSub.remove();
      respSub.remove();
      if (timer) clearInterval(timer);
    };
  }, [session, lastSeenNotifId]);

  async function finishLogin(origin, res) {
    setPassword('');
    await storeDeviceToken(res.deviceToken);
    if (res.mfaSetupRequired || !res.refreshToken) {
      throw Object.assign(new Error(tr('mfaRequiredSetup')), { code: 'MFA_SETUP_REQUIRED' });
    }
    const s = { origin, accessToken: res.accessToken, refreshToken: res.refreshToken };
    await saveSession(s);
    await refresh(s);
    await syncNativePushRegistration(s, { prompt: true });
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

  const webHashMap = { tasks: 'board', projects: 'projects', files: 'files' };

  return (
    <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
      <View style={styles.tabs}>
        <Text style={styles.heading}>{tr('appTitle')}</Text>
        <View style={styles.tabs}>
          {MOBILE_LANGUAGES.map(code => (
            <Button
              key={`lang-${code}`}
              title={code === 'hy' ? 'ՀԱՅ' : code === 'ru' ? 'РУС' : 'ENG'}
              disabled={lang === code}
              onPress={() => selectLanguage(code)}
            />
          ))}
        </View>
      </View>
      {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
      {policy?.updateAvailable && (
        <View style={styles.row}>
          <Text>{policy.required ? tr('updateRequired') : tr('updateAvailable')} · {policy.latest}</Text>
          {(policy.storeUrl || policy.downloadUrl)
            ? button(tr('downloadUpdate'), () => Linking.openURL(policy.storeUrl || (policy.downloadUrl.startsWith('/') ? `${organization(address)}${policy.downloadUrl}` : policy.downloadUrl)), 'dl-upd')
            : <Text>{tr('noStoreLink')}</Text>}
        </View>
      )}
      {!session ? (
        <>
          <Text>{tr('httpsUrlLabel')}</Text>
          <TextInput style={styles.input} autoCapitalize="none" keyboardType="url" placeholder="https://bebest.am" value={address} onChangeText={v => { setAddress(v); setPolicy(null); }} />
          <Text>{tr('emailLabel')}</Text>
          <TextInput style={styles.input} autoCapitalize="none" keyboardType="email-address" value={email} onChangeText={setEmail} />
          <Text>{tr('passwordLabel')}</Text>
          <TextInput style={styles.input} secureTextEntry value={password} onChangeText={setPassword} />
          {!!mfaChallengeId && (
            <>
              <Text>{tr('mfaCodeLabel')}</Text>
              <TextInput style={styles.input} autoCapitalize="none" value={mfaCode} onChangeText={setMfaCode} />
            </>
          )}
          {button(mfaChallengeId ? tr('confirmMfa') : tr('signIn'), login, 'auth-submit')}
        </>
      ) : (
        <>
          <Text>{data?.me.name}</Text>
          {button(tr('refresh'), () => refresh(session), 'refresh-btn')}
          {!!liveNotifAlert && (
            <View style={[styles.row, styles.alertBox]}>
              <Text style={styles.title}>🔔 {liveNotifAlert.title}</Text>
              {!!liveNotifAlert.body && <Text>{liveNotifAlert.body}</Text>}
              <View style={styles.tabs}>
                {button(tr('toTasks'), async () => {
                  await authedCall(session, 'notifications/read', { method: 'POST', body: { id: liveNotifAlert.id } }).catch(() => {});
                  setLiveNotifAlert(null);
                  setTab('tasks');
                  await refresh(session);
                }, 'alert-open')}
                {button(tr('ok'), () => setLiveNotifAlert(null), 'alert-dismiss')}
              </View>
            </View>
          )}
          {data && !policy?.required && (
            <>
              <View style={styles.row}>
                <Text style={styles.title}>{tr('notifTitle')}: {notifData.preferences?.enabled ? tr('notifOn') : tr('notifOff')}</Text>
                <Text>{tr('notifUnread')}: {Number(notifData.unreadCount || 0)}</Text>
                {!!pushRegStatus && (
                  <Text>
                    {pushRegStatus === 'registered'
                      ? `${tr('pushRegistered')} (${Platform.OS})`
                      : pushRegStatus === 'denied'
                        ? tr('pushDenied')
                        : tr('pushUnavailable')}
                  </Text>
                )}
                {!!pushTestMsg && <Text>{pushTestMsg}</Text>}
                <View style={styles.tabs}>
                  {button(
                    notifData.preferences?.enabled ? tr('notifDisable') : tr('notifEnable'),
                    async () => {
                      const nextEnabled = !notifData.preferences?.enabled;
                      const res = await authedCall(session, 'notifications/preferences', {
                        method: 'PUT',
                        body: { enabled: nextEnabled, notifyAssigned: true, notifyUpdated: true, mobilePlatform: Platform.OS },
                      });
                      setNotifData(prev => ({ ...prev, preferences: res.preferences }));
                      if (nextEnabled) {
                        await syncNativePushRegistration(session, { prompt: true });
                        await refresh(session);
                      }
                    },
                    'toggle-notif'
                  )}
                  {pushRegStatus === 'registered' && button(
                    tr('pushTestBtn'),
                    async () => {
                      try {
                        const r = await authedCall(session, 'push/mobile/test', { method: 'POST', body: {} });
                        setPushTestMsg(r.ok ? tr('pushTestOk') : (r.errors?.[0] || tr('pushTestFail')));
                      } catch (e) {
                        setPushTestMsg(e?.message || tr('pushTestFail'));
                      }
                    },
                    'test-push'
                  )}
                </View>
              </View>
              <View style={styles.tabs}>
                {TAB_KEYS.map(key => {
                  const lbl = tr(`tab_${key}`);
                  return (
                    <Button
                      key={key}
                      title={key === 'notifications' && notifData.unreadCount ? `${lbl} (${notifData.unreadCount})` : lbl}
                      disabled={key === tab}
                      onPress={() => setTab(key)}
                    />
                  );
                })}
              </View>
              {['tasks', 'projects', 'files'].includes(tab) && button(
                tr('openInWeb'),
                () => Linking.openURL(`${session.origin}/#${webHashMap[tab] || 'board'}`),
                'web-workspace'
              )}
              {tab === 'tasks' && data.tasks.map(t => {
                const editable = ['super_admin', 'admin', 'manager'].includes(data.me.access)
                  || t.assigneeId === data.me.id
                  || t.createdBy === data.me.id
                  || t.managerId === data.me.id
                  || t.directorId === data.me.id
                  || t.coassignees.includes(data.me.id);
                const stageKey = ['manager_review', 'director_review', 'approved', 'rejected'].includes(t.approvalStage)
                  ? `stage_${t.approvalStage}`
                  : '';
                const stLbl = stageKey ? tr(stageKey) : null;
                const isMgr = ['super_admin', 'admin', 'manager'].includes(data.me.access) || t.managerId === data.me.id;
                const isDir = ['super_admin', 'admin'].includes(data.me.access);
                const deadlineLbl = t.deadlineState === 'overdue'
                  ? `⚠ ${tr('dueOverdue')}${t.overdueDays ? ` (${t.overdueDays}d)` : ''}`
                  : t.deadlineState === 'due_today'
                    ? `⏰ ${tr('dueToday')}`
                    : t.deadlineState === 'approaching'
                      ? `⏳ ${tr('dueApproaching')}`
                      : null;
                const sub = [
                  t.workflowType === 'ticket' ? `#TK-${t.id}` : null,
                  data.projects.find(p => p.id === t.projectId)?.name,
                  tr(`status_${t.status}`),
                  stLbl,
                  t.checklistTotal ? `☑ ${t.checklistDone || 0}/${t.checklistTotal}` : null,
                  t.due,
                  deadlineLbl,
                  t.managerNotified ? `👔 ${tr('mgrNotified')}` : null,
                  t.directorNotified ? `🛡 ${tr('dirNotified')}` : null,
                ].filter(Boolean).join(' · ');
                return entry(
                  t.title,
                  sub,
                  editable && (
                    <View style={styles.tabs}>
                      {(t.approvalStage === 'none' || !t.approvalStage || t.approvalStage === 'rejected') && button(tr('btnToManager'), async () => {
                        await authedCall(session, 'tasks/' + t.id + '/approval', { method: 'POST', body: { action: 'submit_manager' } });
                        await refresh(session);
                      }, `sub-${t.id}`)}
                      {t.approvalStage === 'manager_review' && isMgr && button(tr('btnToDirector'), async () => {
                        await authedCall(session, 'tasks/' + t.id + '/approval', { method: 'POST', body: { action: 'manager_approve' } });
                        await refresh(session);
                      }, `map-${t.id}`)}
                      {(t.approvalStage === 'director_review' || (t.approvalStage === 'manager_review' && isDir)) && isDir && button(tr('btnApprove'), async () => {
                        await authedCall(session, 'tasks/' + t.id + '/approval', { method: 'POST', body: { action: 'director_approve', markDone: true } });
                        await refresh(session);
                      }, `dap-${t.id}`)}
                      {STATUS_KEYS.filter(k => k !== t.status).map(k => button(tr(`status_${k}`), async () => {
                        await authedCall(session, 'tasks/' + t.id, { method: 'PUT', body: { status: k } });
                        await refresh(session);
                      }, `${t.id}-${k}`))}
                    </View>
                  ),
                  t.id
                );
              })}
              {tab === 'files' && fileState && (
                <>
                  <View style={styles.row}>
                    <Text style={styles.title}>{tr('quotaTitle')}</Text>
                    <Text>{tr('quotaUsed')}: {fmtBytes(fileState.quota.usedBytes)} / {fmtBytes(fileState.quota.maxStorageBytes)} ({fileState.quota.usedPct}%)</Text>
                    <Text>{tr('quotaFree')}: {fmtBytes(fileState.quota.freeBytes)}</Text>
                  </View>
                  <View style={styles.row}>
                    <Text style={styles.title}>{tr('uploadTextTitle')}</Text>
                    <TextInput style={styles.input} placeholder={tr('uploadFilePlaceholder')} value={noteTitle} onChangeText={setNoteTitle} />
                    <TextInput style={styles.input} placeholder={tr('uploadBodyPlaceholder')} value={noteBody} onChangeText={setNoteBody} multiline />
                    {uploadPct !== null && <Text>{tr('uploadProgress')}: {uploadPct}%</Text>}
                    {button(tr('sendFile'), async () => {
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
                      {button(tr('toTrash'), async () => {
                        await authedCall(session, 'files/' + f.id, { method: 'DELETE' });
                        await refresh(session);
                      }, 'del-' + f.id)}
                    </View>,
                    'own-' + f.id
                  ))}
                  {fileState.sharedWithMe.map(f => entry(
                    `[${tr('receivedPrefix')}] ${f.originalName}`,
                    `${fmtBytes(f.sizeBytes)} · ${tr('fromAuthor')} ${f.ownerName}`,
                    null,
                    'sh-' + f.id
                  ))}
                </>
              )}
              {tab === 'notifications' && (
                <>
                  <View style={styles.tabs}>
                    {button(tr('markAllRead'), async () => {
                      await authedCall(session, 'notifications/read-all', { method: 'POST', body: {} });
                      await refresh(session);
                    }, 'read-all-notif')}
                  </View>
                  {(notifData.notifications || []).length
                    ? notifData.notifications.map(n => entry(
                        `${n.readAt ? '' : '● '}${n.title}`,
                        [n.body, n.createdAt].filter(Boolean).join(' · '),
                        <View style={styles.tabs}>
                          {!n.readAt && button(tr('markRead'), async () => {
                            await authedCall(session, 'notifications/read', { method: 'POST', body: { id: n.id } });
                            await refresh(session);
                          }, 'read-' + n.id)}
                          {!!n.taskId && button(tr('openTasks'), () => setTab('tasks'), 'open-t-' + n.id)}
                        </View>,
                        'nf-' + n.id
                      ))
                    : <Text>{tr('noNotifs')}</Text>}
                </>
              )}
              {tab === 'projects' && data.projects.map(p => entry(p.name, [p.client, p.deadline].filter(Boolean).join(' · '), null, p.id))}
              {tab === 'team' && data.users.filter(u => u.active).map(u => entry(u.name, [u.title, u.email].filter(Boolean).join(' · '), null, u.id))}
            </>
          )}
          {button(tr('signOut'), async () => {
            try { await authedCall(session, 'logout', { method: 'POST' }); }
            finally { await clear(); setPolicy(null); }
          }, 'sign-out')}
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
