import React,{useEffect,useState} from 'react';
import {AppState,Button,Linking,Platform,ScrollView,StyleSheet,Text,TextInput,View} from 'react-native';
import * as SecureStore from 'expo-secure-store';
import {organization,call} from './api.mjs';
import manifest from './app.json';

const sessionKey='smarttech.session.v1';
const statuses={todo:'К выполнению',progress:'В работе',review:'На проверке',done:'Готово'};
export default function App() {
  const [address,setAddress]=useState(process.env.EXPO_PUBLIC_APP_URL || '');
  const [email,setEmail]=useState(''),[password,setPassword]=useState('');
  const [session,setSession]=useState(null),[data,setData]=useState(null),[policy,setPolicy]=useState(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[tab,setTab]=useState('Задачи');
  async function clear() {
    await SecureStore.deleteItemAsync(sessionKey);
    setSession(null); setData(null);
  }
  async function act(fn) {
    setBusy(true); setError('');
    try { await fn(); } catch (e) { setError(e.message); if(e.status===401) await clear(); }
    finally { setBusy(false); }
  }
  async function versions(origin) {
    const result=await call(origin,'mobile/version?platform='+Platform.OS+'&version='+manifest.expo.version);
    setPolicy(result); return result;
  }
  async function refresh(s) {
    const current=await versions(s.origin);
    if (!current.required) setData(await call(s.origin,'state',{token:s.token}));
  }
  useEffect(()=>{act(async()=>{
    const saved=await SecureStore.getItemAsync(sessionKey);
    if(saved) { const s=JSON.parse(saved); setAddress(s.origin); setSession(s); await refresh(s); }
  });},[]);
  useEffect(()=>{
    const sub=AppState.addEventListener('change',state=>{if(state==='active' && session) act(()=>refresh(session));});
    return ()=>sub.remove();
  },[session]);
  async function login() {
    const origin=organization(address);
    if ((await versions(origin)).required) return;
    const {token}=await call(origin,'mobile/login',{method:'POST',body:{email,password}});
    setPassword('');
    const s={origin,token};
    await SecureStore.setItemAsync(sessionKey,JSON.stringify(s),{keychainAccessible:SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY});
    setSession(s); await refresh(s);
  }
  const button=(label,fn,key=label)=><Button key={key} title={label} disabled={busy} onPress={()=>act(fn)} />;
  const entry=(title,detail,child,key)=><View key={key} style={styles.row}><Text style={styles.title}>{title}</Text><Text>{detail}</Text>{child}</View>;
  return <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
    <Text style={styles.heading}>Smart Tech PM</Text>
    {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    {policy?.updateAvailable && <View style={styles.row}><Text>{policy.required?'Для продолжения обновите приложение':'Доступна новая версия'} · {policy.latest}</Text>
      {policy.storeUrl ? button('Открыть магазин',()=>Linking.openURL(policy.storeUrl)) : <Text>Ссылка на магазин пока не опубликована.</Text>}</View>}
    {!session ? <>
      <Text>HTTPS-адрес организации</Text><TextInput style={styles.input} autoCapitalize="none" keyboardType="url" value={address} onChangeText={v=>{setAddress(v);setPolicy(null);}}/>
      <Text>Email</Text><TextInput style={styles.input} autoCapitalize="none" keyboardType="email-address" value={email} onChangeText={setEmail}/>
      <Text>Пароль</Text><TextInput style={styles.input} secureTextEntry value={password} onChangeText={setPassword}/>
      {button('Войти',login)}</> : <>
      <Text>{data?.me.name}</Text>{button('Обновить',()=>refresh(session))}
      {data && !policy?.required && <>
        <View style={styles.tabs}>{['Задачи','Проекты','Команда'].map(name=><Button key={name} title={name} disabled={name===tab} onPress={()=>setTab(name)}/>)}</View>
        {tab==='Задачи' && data.tasks.map(t=>{
          const editable=['admin','manager'].includes(data.me.access) || t.assigneeId===data.me.id || t.createdBy===data.me.id || t.coassignees.includes(data.me.id);
          return entry(t.title,[data.projects.find(p=>p.id===t.projectId)?.name,statuses[t.status],t.due].filter(Boolean).join(' · '),
            editable && <View>{Object.keys(statuses).filter(k=>k!==t.status).map(k=>button(statuses[k],async()=>{
              await call(session.origin,'tasks/'+t.id,{method:'PUT',token:session.token,body:{status:k}}); await refresh(session);
            },k))}</View>,t.id);
        })}
        {tab==='Проекты' && data.projects.map(p=>entry(p.name,[p.client,p.deadline].filter(Boolean).join(' · '),null,p.id))}
        {tab==='Команда' && data.users.filter(u=>u.active).map(u=>entry(u.name,[u.title,u.email].filter(Boolean).join(' · '),null,u.id))}
      </>}
      {button('Выйти',async()=>{try {await call(session.origin,'logout',{method:'POST',token:session.token});}finally{await clear();setPolicy(null);}})}
    </>}
  </ScrollView>;
}
const styles=StyleSheet.create({page:{paddingHorizontal:20,paddingTop:60,paddingBottom:42,gap:12},heading:{fontSize:28,fontWeight:'700'},title:{fontSize:17,fontWeight:'600'},row:{borderTopWidth:1,borderColor:'#bdc7d1',paddingVertical:12,gap:5},input:{borderWidth:1,borderColor:'#8997a5',padding:10,borderRadius:5},error:{color:'#a32323'},tabs:{flexDirection:'row',justifyContent:'space-between'}});
