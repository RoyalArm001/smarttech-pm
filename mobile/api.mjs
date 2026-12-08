export function organization(value) {
  const url = new URL(value.trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Введите HTTPS-адрес организации');
  return url.origin;
}
export async function call(origin,route,{token,method='GET',body}={}) {
  const headers={'X-Requested-With':'fetch','Accept':'application/json'};
  if (token) headers.Authorization='Bearer '+token;
  if (body) headers['Content-Type']='application/json';
  const response=await fetch(origin+'/api/v1/'+route,{method,headers,body:body?JSON.stringify(body):undefined,credentials:'omit',redirect:'error'});
  const result=await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'Ошибка запроса'),{status:response.status,code:result.code});
  return result;
}
