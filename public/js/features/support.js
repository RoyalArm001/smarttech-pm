/* Authenticated Help form. Screenshots stay in memory and go only to the server-selected Super Admin mailbox(es). */
(() => {
  const words={
    open:['Հաղորդել խնդրի մասին','Сообщить о проблеме','Report a problem'],
    privacy:['Նամակն ու նկարները կուղարկվեն միայն ակտիվ Super Admin-ներին։ Մի՛ կցեք գաղտնաբառեր կամ գաղտնի տվյալներ։','Письмо и изображения получат только активные Super Admin. Не прикладывайте пароли или секретные данные.','Only active Super Admins receive the email and images. Do not include passwords or secrets.'],
    subject:['Թեմա','Тема','Subject'], description:['Խնդրի նկարագրություն կամ հարց','Описание проблемы или вопрос','Problem description or question'],
    category:['Հաղորդման տեսակ','Тип обращения','Report type'], bug:['Սխալ','Ошибка','Bug'],question:['Հարց','Вопрос','Question'],access:['Հասանելիության խնդիր','Проблема с доступом','Access issue'],other:['Այլ','Другое','Other'],
    urgency:['Հրատապություն','Срочность','Priority'],normal:['Սովորական','Обычная','Normal'],high:['Բարձր','Высокая','High'],urgent:['Հրատապ՝ աշխատանքը կանգնած է','Срочно — работа остановлена','Urgent — work is blocked'],
    more:['Լրացուցիչ տեղեկություններ','Дополнительные сведения','Additional details'],steps:['Ինչպե՞ս կրկնել խնդիրը․ քայլերը','Как повторить проблему: шаги','Steps to reproduce'],
    expected:['Ի՞նչ արդյունք էիք սպասում','Какой результат ожидался','Expected result'],context:['Ե՞րբ և ո՞ր բաժնում նկատեցիք, ի՞նչ սարքով, ենթադրվող պատճառը','Когда и в каком разделе заметили, устройство, предполагаемая причина','When and where noticed, device, suspected cause'],
    images:['Նկարներ՝ առավելագույնը 3, յուրաքանչյուրը՝ մինչև 1 ՄԲ (PNG, JPEG, WebP)','Изображения: до 3, каждое до 1 МБ (PNG, JPEG, WebP)','Images: up to 3, up to 1 MB each (PNG, JPEG, WebP)'],
    remove:['Հեռացնել','Удалить','Remove'],send:['Ուղարկել Super Admin-ին','Отправить Super Admin','Send to Super Admin'],close:['Փակել','Закрыть','Close'],
    sending:['Ուղարկվում է…','Отправка…','Sending…'],sent:['Նամակն ընդունվել է ուղարկման համար։','Письмо принято почтовым сервером.','The mail server accepted your report.'],
    partial:['Նամակն ընդունվել է Super Admin-ների մի մասի համար։ Մի ուղարկեք կրկին՝ կրկնօրինակներից խուսափելու համար։','Письмо принято не для всех Super Admin. Не повторяйте отправку, чтобы избежать дублей.','Mail was accepted for some Super Admins. Avoid resending to prevent duplicates.'],
    unavailable:['Ուղարկումը հասանելի չէ։ Դիմեք Super Admin-ին այլ կապի միջոցով։','Отправка недоступна. Свяжитесь с Super Admin другим способом.','Sending is unavailable. Contact a Super Admin another way.'],
    failed:['Ուղարկումը հաստատել չհաջողվեց։ Լրացված տվյալները պահպանված են այս պատուհանում։','Не удалось подтвердить отправку. Заполненные данные сохранены в этом окне.','Sending could not be confirmed. Your entries remain in this window.'],
    limited:['Չափազանց հաճախակի ուղարկում․ փորձեք 10 րոպեից։','Слишком частая отправка. Повторите через 10 минут.','Too many attempts. Try again in 10 minutes.'],
    invalid:['Ստուգեք դաշտերը և կցորդները։','Проверьте поля и вложения.','Check the fields and attachments.'],
    discard:['Փակե՞լ և հեռացնե՞լ սևագիրը։','Закрыть и удалить черновик обращения?','Close and discard the report draft?'],
  };
  const lang=()=>window.AppI18n?.language || 'ru';
  const tr=k=>words[k][lang()==='am'?0:lang()==='en'?2:1];
  let current=null;
  function open(api) {
    if(current?.isConnected){current.showModal();return;}
    const dialog=document.createElement('dialog'); dialog.className='support-dialog'; current=dialog;
    const form=document.createElement('form');
    const heading=document.createElement('h2'); heading.id='supportTitle';heading.textContent=tr('open');
    dialog.setAttribute('aria-labelledby',heading.id);
    const intro=document.createElement('p');intro.className='sub';intro.textContent=tr('privacy');
    form.append(heading,intro);
    const controls={};
    const field=(key,tag,max,required=false,parent=form)=>{
      const label=document.createElement('label');label.className='field';
      const caption=document.createElement('span');caption.textContent=tr(key)+(required?' *':'');
      const el=document.createElement(tag);el.name=key;el.required=required;el.setAttribute('aria-label',tr(key));
      if(max)el.maxLength=max;if(tag==='textarea')el.rows=3;
      label.append(caption,el);parent.append(label);controls[key]=el;return el;
    };
    field('subject','input',120,true);field('description','textarea',4000,true);
    const row=document.createElement('div');row.className='support-options';form.append(row);
    for(const [key,values] of [['category',['bug','question','access','other']],['urgency',['normal','high','urgent']]]){
      const select=field(key,'select',0,true,row);
      for(const value of values){const option=document.createElement('option');option.value=value;option.textContent=tr(value);select.append(option);}
    }
    const details=document.createElement('details'),summary=document.createElement('summary');summary.textContent=tr('more');details.append(summary);form.append(details);
    field('steps','textarea',2000,false,details);field('expected','textarea',1000,false,details);field('context','textarea',1000,false,details);
    const picker=field('images','input');picker.type='file';picker.multiple=true;picker.accept='image/png,image/jpeg,image/webp';
    const previews=document.createElement('div');previews.className='support-images';form.append(previews);
    const status=document.createElement('p');status.setAttribute('role','status');status.setAttribute('aria-live','polite');form.append(status);
    const actions=document.createElement('div');actions.className='actions';form.append(actions);
    const send=document.createElement('button');send.type='submit';send.className='btn primary';send.textContent=tr('send');
    const close=document.createElement('button');close.type='button';close.className='btn';close.textContent=tr('close');actions.append(send,close);
    let files=[],busy=false,reading=false,dirty=false,complete=false;
    form.addEventListener('input',()=>{dirty=true;});
    const canClose=()=>!busy&&!reading&&(!dirty||complete||window.confirm(tr('discard')));
    close.onclick=()=>{if(canClose())dialog.close();};
    dialog._requestClose=()=>{if(canClose())dialog.close();};
    dialog.addEventListener('cancel',e=>{if(!canClose())e.preventDefault();});
    dialog.addEventListener('close',()=>{dialog.remove();if(current===dialog)current=null;},{once:true});
    const redraw=()=>{
      previews.replaceChildren();
      files.forEach((file,i)=>{
        const card=document.createElement('div');card.className='support-image';
        const img=document.createElement('img');img.src=`data:${file.type};base64,${file.base64}`;img.alt=file.name;
        const caption=document.createElement('span');caption.textContent=file.name;caption.setAttribute('data-no-translate','');
        const remove=document.createElement('button');remove.type='button';remove.className='btn sm';remove.textContent=tr('remove');remove.disabled=busy;
        remove.onclick=()=>{files.splice(i,1);dirty=true;redraw();};card.append(img,caption,remove);previews.append(card);
      });
    };
    picker.onchange=async()=>{
      const selected=[...picker.files];picker.value='';
      if(files.length+selected.length>3||selected.some(f=>!['image/png','image/jpeg','image/webp'].includes(f.type)||!f.size||f.size>1024*1024)){
        status.textContent=tr('images');return;
      }
      reading=true;send.disabled=true;picker.disabled=true;close.disabled=true;
      try{
        const added=await Promise.all(selected.map(file=>new Promise((resolve,reject)=>{
          const reader=new FileReader();reader.onerror=reject;reader.onload=()=>resolve({name:file.name.slice(0,150),type:file.type,base64:String(reader.result).split(',')[1]});reader.readAsDataURL(file);
        })));
        files.push(...added);dirty=true;status.textContent='';redraw();
      }catch{status.textContent=tr('failed');}
      finally{reading=false;send.disabled=false;picker.disabled=false;close.disabled=false;}
    };
    form.onsubmit=async e=>{
      e.preventDefault();if(busy||reading||complete||!form.reportValidity())return;
      const payload=Object.fromEntries(['subject','description','category','urgency','steps','expected','context'].map(k=>[k,controls[k].value.trim()]));
      payload.attachments=files;payload.language=lang();busy=true;
      for(const el of form.querySelectorAll('input,textarea,select,button'))el.disabled=true;
      status.textContent=tr('sending');
      try{
        const result=await api('POST','/api/support/report',payload);
        if(!result?.ok)throw new Error('Invalid response');
        complete=true;dirty=false;status.textContent=tr(result.delivery==='partial'?'partial':'sent');
      }catch(err){
        const key=err.code==='SUPPORT_RATE_LIMIT'?'limited':err.code==='SUPPORT_UNAVAILABLE'?'unavailable':err.code==='SUPPORT_IMAGES'||err.code==='SUPPORT_INVALID'?'invalid':'failed';
        status.textContent=tr(key);
      }finally{
        busy=false;
        for(const el of form.querySelectorAll('input,textarea,select,button'))el.disabled=complete;
        close.disabled=false;
      }
    };
    dialog.append(form);document.body.append(dialog);dialog.showModal();controls.subject.focus();
  }
  function bind(root,{api,user}) {
    if(!user){if(current?.open)current.close();return;}
    if(!root.querySelector('#helpSearch')||root.querySelector('[data-support-open]'))return;
    const button=document.createElement('button');button.type='button';button.className='btn primary support-open';button.dataset.supportOpen='';button.textContent=tr('open');
    button.onclick=()=>open(api);root.prepend(button);
  }
  window.SmartTechSupport={bind,close:()=>{if(current){current.close();current.remove();current=null;}}};
})();
