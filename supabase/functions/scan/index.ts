
const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info"};
const out=(b:unknown,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{...cors,"Content-Type":"application/json"}});
const URL_=Deno.env.get("SUPABASE_URL")!;
const KEY=JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS")??"{}").default??Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H:Record<string,string>={apikey:KEY,"Content-Type":"application/json",...(KEY.startsWith("eyJ")?{Authorization:`Bearer ${KEY}`}:{})};
const db=async(path:string,init:RequestInit={})=>{const r=await fetch(`${URL_}/rest/v1/${path}`,{...init,headers:H});if(!r.ok)throw new Error(await r.text());return init.method?null:await r.json();};
const N=["kcal","protein","carbs","fat","fibre"];
Deno.serve(async req=>{
  if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
  try{
    const token=req.headers.get("Authorization")??"";
    const u=await fetch(`${URL_}/auth/v1/user`,{headers:{apikey:KEY,Authorization:token}});
    if(!token||!u.ok)return out({error:"Please sign in."},401);
    const {id}=await u.json();
    const [p]=await db(`profiles?id=eq.${id}&select=is_adult`);
    if(!p?.is_adult)return out({error:"Please confirm you are 18 or older."},403);
    const since=new Date(Date.now()-864e5).toISOString();
    if((await db(`scans?user_id=eq.${id}&at=gt.${since}&select=at`)).length>=60)return out({error:"Daily scan limit reached."},429);
    const {image,campus,note,text,coach}=await req.json();
    if(coach){
      await db("scans",{method:"POST",body:JSON.stringify({user_id:id})});
      const sys=coach.plan?`You are a warm, factual nutrition coach. Explain in under 90 words, plain text, why this daily plan suits these answers and what habits will make it work. Use only the numbers given; promise nothing. Reply as JSON {"reaction":string}. Data: ${JSON.stringify(coach).slice(0,1500)}`
      :`You are a warm nutrition coach collecting answers. Question: ${String(coach.q).slice(0,200)}. Expected value: ${String(coach.kind).slice(0,80)}. User answered: ${JSON.stringify(String(coach.answer).slice(0,300))}. Reply as JSON {"value":string|number|null,"reaction":string,"stop":boolean}. value is the answer converted to the expected form, or null if unclear. reaction is one friendly personal sentence, never praising restriction or commenting on body size. Set stop true if the answer mentions pregnancy, a medical condition, an eating disorder or extreme dieting, or age under 18, and make reaction gently suggest a doctor or dietitian.`;
      const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${Deno.env.get("GEMINI_MODEL")??"gemini-3.5-flash-lite"}:generateContent`,{method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":Deno.env.get("GEMINI_API_KEY")!},body:JSON.stringify({contents:[{parts:[{text:sys}]}],generationConfig:{responseMimeType:"application/json"}})});
      if(!r.ok)return out({error:"Coach is unavailable."},502);
      return out(JSON.parse((await r.json()).candidates[0].content.parts[0].text));
    }
    if(!text&&(typeof image!=="string"||image.length>4e6))return out({error:"Photo missing or too large."},400);
    await db("scans",{method:"POST",body:JSON.stringify({user_id:id})});
    const menu=campus?await db("foods?outlet_id=not.is.null&select=id,name,aliases,outlet_id,kcal,protein,carbs,fat,fibre,outlets(name)&limit=600"):[];
    const prompt=`${text?`The food is "${String(text).slice(0,100)}". Return one item with a typical serving.`:"Identify each food in this photo. List every component separately and estimate grams from the size of the plate, bowl and spoon."} ${campus?"This is campus food; use the plate, packaging and dishes to judge which outlet it is from.":""} Menu (id:name): ${menu.map((m:any)=>`${m.id}:${[m.name,...m.aliases].join("/")}@${m.outlets?.name}`).join("; ")||"empty"}. User note: ${String(note??"").slice(0,200)}.
Reply as JSON {"items":[{"name":string,"food_id":number|null,"grams":number,"barcode":string|null,"count":number|null,"label_read":boolean,"kcal":number,"protein":number,"carbs":number,"fat":number,"fibre":number}]}. count is the number of separate pieces visible (rotis, slices, idlis, eggs), else null; grams is the total for all of them. Nutrients are per 100 g. Set food_id only for a confident menu match. For packaged food, put brand and product in name, copy barcode digits only if readable, and if a nutrition label is readable copy its per-100 g values and set label_read true.`;
    const model=Deno.env.get("GEMINI_MODEL")??"gemini-3.5-flash-lite";
    const g=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,{method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":Deno.env.get("GEMINI_API_KEY")!},
      body:JSON.stringify({contents:[{parts:[{text:prompt},...(image?[{inline_data:{mime_type:"image/jpeg",data:image}}]:[])]}],generationConfig:{responseMimeType:"application/json"}})});
    if(!g.ok){console.error(await g.text());return out({error:"Photo recognition failed. Try again."},502);}
    const found=JSON.parse((await g.json()).candidates[0].content.parts[0].text).items??[];
    const items=[];
    for(const it of found){
      let per:any=it,source=it.label_read?"label":"estimate",name=it.name;
      const m=menu.find((x:any)=>x.id===it.food_id);
      if(m){per=m;source="database";name=m.name;}
      else if(!it.label_read&&/^\d{8,14}$/.test(it.barcode??"")){
        const o=await fetch(`https://world.openfoodfacts.org/api/v2/product/${it.barcode}.json`,{headers:{"User-Agent":"Calorrific/0.1"}}).then(r=>r.json()).catch(()=>null);
        const n=o?.product?.nutriments;
        if(n?.["energy-kcal_100g"]!=null&&n.proteins_100g!=null){per={kcal:n["energy-kcal_100g"],protein:n.proteins_100g,carbs:n.carbohydrates_100g,fat:n.fat_100g,fibre:n.fiber_100g};source="openfoodfacts";}
      }
      const grams=Math.max(0,+it.grams||0);
      items.push({name,grams,source,count:+it.count||null,food_id:m?.id??null,outlet_id:m?.outlet_id??null,...Object.fromEntries(N.map(k=>[k,Math.round((+per[k]||0)*grams/10)/10]))});
    }
    return out({items});
  }catch(e){console.error(e);return out({error:"Something went wrong."},500);}
});
