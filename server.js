const express = require("express");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { Readable } = require("node:stream");

const app = express();
const PORT = process.env.PORT || 3000;
const YTDLP = process.env.YTDLP_PATH || "/opt/yt-dlp/bin/yt-dlp";
const COBALT_API_URL = (process.env.COBALT_API_URL || "").trim().replace(/\/?$/, "/");
const PUBLIC_DIR = path.join(__dirname, "public");
const ALLOWED_HOSTS = [
  "youtube.com","youtu.be","youtube-nocookie.com","instagram.com","instagr.am",
  "tiktok.com","vm.tiktok.com","facebook.com","fb.watch","fb.com","x.com","twitter.com",
  "reddit.com","redd.it","v.redd.it","vimeo.com","dailymotion.com","twitch.tv",
  "clips.twitch.tv","pinterest.com","pin.it","snapchat.com","soundcloud.com",
  "streamable.com","bilibili.com","tumblr.com","linkedin.com","bsky.app",
  "loom.com","newgrounds.com","ok.ru","rutube.ru","vk.com","vk.ru"
];
const COBALT_HOSTS = [
  "bilibili.com","bsky.app","dailymotion.com","instagram.com","facebook.com",
  "loom.com","newgrounds.com","ok.ru","pinterest.com","reddit.com","rutube.ru",
  "snapchat.com","soundcloud.com","streamable.com","tiktok.com","tumblr.com",
  "twitch.tv","x.com","twitter.com","vimeo.com","vk.com","vk.ru","youtube.com","youtu.be",
  "instagr.am","fb.watch","fb.com","redd.it","v.redd.it","pin.it","vm.tiktok.com",
  "clips.twitch.tv","youtube-nocookie.com"
];
let activeDownloads = 0;
const activeJobs = new Map();
const activeCobaltJobs = new Map();
const cobaltPreviews = new Map();
const recentRequests = new Map();

app.disable("x-powered-by");
app.use(express.json({limit:"20kb"}));
app.use(express.static(PUBLIC_DIR, {
  extensions:["html"],
  setHeaders(res,filePath) {
    if(path.basename(filePath)==="index.html") {
      res.setHeader("Cache-Control","no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma","no-cache");
      res.setHeader("Expires","0");
    }
  }
}));

function validUrl(value) {
  let u;
  try { u = new URL(value); } catch { return null; }
  if (!["http:","https:"].includes(u.protocol) || u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./,"");
  const allowed = ALLOWED_HOSTS.some(d => host === d || host.endsWith("." + d));
  if (!allowed) return null;
  return u;
}
function hostMatches(host, domain) {
  return host === domain || host.endsWith("." + domain);
}
function isCobaltSupported(u) {
  if (!COBALT_API_URL || !u) return false;
  const host = u.hostname.toLowerCase().replace(/^www\./,"");
  return COBALT_HOSTS.some(d => hostMatches(host,d));
}
function isTikTok(u) {
  const host = u.hostname.toLowerCase().replace(/^www\./,"");
  return hostMatches(host,"tiktok.com");
}
function platformName(u) {
  const host = u.hostname.toLowerCase().replace(/^www\./,"");
  const names = [
    ["tiktok.com","TikTok"],["instagram.com","Instagram"],["facebook.com","Facebook"],
    ["reddit.com","Reddit"],["x.com","X"],["twitter.com","X"],["pinterest.com","Pinterest"],
    ["soundcloud.com","SoundCloud"],["snapchat.com","Snapchat"],["youtube.com","YouTube"],
    ["youtu.be","YouTube"],["bilibili.com","Bilibili"],["vimeo.com","Vimeo"]
  ];
  const found = names.find(([domain]) => hostMatches(host,domain));
  return found ? found[1] : "esta plataforma";
}
function rememberCobaltPreview(ticket, url, data, format="video") {
  const now = Date.now();
  for (const [key,value] of cobaltPreviews) {
    if (now - value.createdAt > 4 * 60 * 1000) cobaltPreviews.delete(key);
  }
  if (cobaltPreviews.size > 100) cobaltPreviews.clear();
  cobaltPreviews.set(ticket,{url,data,format,createdAt:now});
}
async function requestCobalt(url, format="video", signal=null) {
  if (!COBALT_API_URL) throw new Error("El motor alternativo no está configurado.");
  const response = await fetch(COBALT_API_URL,{
    method:"POST",
    headers:{"Accept":"application/json","Content-Type":"application/json"},
    body:JSON.stringify({
      url,
      videoQuality:"max",
      audioFormat:"mp3",
      audioBitrate:"320",
      downloadMode:format==="audio"?"audio":"auto",
      youtubeVideoCodec:"h264",
      youtubeVideoContainer:"mp4",
      localProcessing:"disabled",
      tiktokFullAudio:format==="audio"
    }),
    signal:signal || AbortSignal.timeout(120000)
  });
  const data = await response.json().catch(()=>({status:"error",error:{code:"respuesta_invalida"}}));
  if (!response.ok || data.status==="error") {
    const code = data.error?.code || data.message || ("HTTP "+response.status);
    throw new Error("Cobalt no pudo procesar el enlace: "+String(code).slice(0,180));
  }
  return data;
}
function safeMediaName(value, fallback) {
  let name = path.basename(String(value || fallback)).replace(/[\\/:*?"<>|\x00-\x1f]/g,"_").trim();
  if (!name || name==="." || name==="..") name=fallback;
  return name.slice(0,140);
}
async function downloadWithCobalt(url, format, dir, jobId=null, prepared=null) {
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(new Error("Tiempo límite agotado.")),300000);
  if (jobId) activeCobaltJobs.set(jobId,controller);
  try {
    const data = prepared || await requestCobalt(url,format,controller.signal);
    let mediaUrl = "";
    let suggestedName = data.filename || "";
    let mediaType = format==="audio"?"audio":"video";

    if (data.status==="tunnel" || data.status==="redirect") {
      mediaUrl = data.url;
    } else if (data.status==="picker") {
      if (format==="audio" && data.audio) {
        mediaUrl = data.audio;
        suggestedName = data.audioFilename || suggestedName;
        mediaType = "audio";
      } else {
        const choices = Array.isArray(data.picker)?data.picker:[];
        const selected = choices.find(x=>x.type==="video") || choices.find(x=>x.type==="gif") || choices[0];
        if (!selected?.url) throw new Error("La página contiene varios elementos, pero no se encontró un archivo descargable.");
        mediaUrl = selected.url;
        mediaType = selected.type || "video";
      }
    } else if (data.status==="local-processing") {
      throw new Error("El sitio requiere un procesamiento local que esta instalación no tiene habilitado.");
    } else {
      throw new Error("Cobalt devolvió un tipo de respuesta no compatible.");
    }

    if (!mediaUrl) throw new Error("El motor alternativo no entregó una dirección de descarga.");
    const target = new URL(mediaUrl);
    const apiOrigin = new URL(COBALT_API_URL).origin;
    if (target.origin !== apiOrigin && target.protocol !== "https:") {
      throw new Error("El motor devolvió una dirección de descarga no segura.");
    }
    if (target.origin === apiOrigin && !target.pathname.startsWith("/tunnel")) {
      throw new Error("La dirección interna de descarga no es válida.");
    }

    const mediaResponse = await fetch(target.href,{signal:controller.signal,redirect:"follow"});
    if (!mediaResponse.ok || !mediaResponse.body) {
      throw new Error("El servidor alternativo no pudo entregar el archivo (HTTP "+mediaResponse.status+").");
    }

    const disposition = mediaResponse.headers.get("content-disposition") || "";
    const headerName = disposition.match(/filename\*?=(?:UTF-8''|"?)([^";]+)/i)?.[1];
    let filename = safeMediaName(suggestedName || headerName,mediaType==="audio"?"audio.mp3":"video.mp4");
    let ext = path.extname(filename);
    if (!ext) {
      const contentType = (mediaResponse.headers.get("content-type") || "").toLowerCase();
      ext = contentType.includes("mpeg")?".mp3":contentType.includes("webm")?".webm":contentType.includes("jpeg")?".jpg":contentType.includes("png")?".png":contentType.includes("gif")?".gif":".mp4";
      filename += ext;
    }
    const file = path.join(dir,crypto.randomUUID()+ext);
    await pipeline(Readable.fromWeb(mediaResponse.body),fs.createWriteStream(file),{signal:controller.signal});
    const stat = fs.statSync(file);
    if (!stat.size) throw new Error("El motor alternativo devolvió un archivo vacío.");
    return {file,filename,size:stat.size};
  } catch(e) {
    if (controller.signal.aborted && !(e instanceof Error && /cancel/i.test(e.message))) {
      throw new Error("La descarga alternativa se canceló o superó el tiempo límite.");
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (jobId && activeCobaltJobs.get(jobId)===controller) activeCobaltJobs.delete(jobId);
  }
}
function rateLimit(req,res,next) {
  const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const old = recentRequests.get(ip) || [];
  const fresh = old.filter(t => now-t < 60_000);
  if (fresh.length >= 8) return res.status(429).json({error:"Demasiadas solicitudes. Espera un minuto."});
  fresh.push(now); recentRequests.set(ip,fresh); next();
}
app.use("/api", rateLimit);

function runYtDlp(args, timeout=180000, jobId=null) {
  return new Promise((resolve,reject) => {
    const child = spawn(YTDLP,args,{stdio:["ignore","pipe","pipe"]});
    let stdout="", stderr="", done=false;
    if(jobId) activeJobs.set(jobId,child);
    const timer=setTimeout(()=>{child.kill("SIGKILL"); if(!done){done=true;reject(new Error("La operación tardó demasiado."));}},timeout);
    child.stdout.on("data",d=>{stdout+=d.toString(); if(stdout.length>2_000_000) child.kill("SIGKILL");});
    child.stderr.on("data",d=>{stderr+=d.toString(); if(stderr.length>500_000) stderr=stderr.slice(-500_000);});
    child.on("error",e=>{clearTimeout(timer); if(jobId) activeJobs.delete(jobId); if(!done){done=true;reject(e);}});
    child.on("close",code=>{clearTimeout(timer); if(jobId && activeJobs.get(jobId)===child) activeJobs.delete(jobId); if(done)return; done=true; if(code===0)resolve(stdout.trim()); else reject(new Error(stderr.trim().split("\n").slice(-3).join(" ") || "No se pudo procesar el enlace."));});
  });
}

app.post("/api/info", async (req,res) => {
  const u=validUrl(req.body?.url);
  if(!u) return res.status(400).json({error:"Enlace no válido o plataforma no admitida."});

  // TikTok usa Cobalt primero: su extractor ofrece una ruta específica para videos
  // y, al solicitar audio, para el sonido original asociado al video.
  if (isTikTok(u) && COBALT_API_URL) {
    try {
      const soundPage = /\/(music|sound)\//i.test(u.pathname);
      const format = soundPage ? "audio" : "video";
      const prepared = await requestCobalt(u.href,format);
      const ticket=crypto.randomUUID();
      rememberCobaltPreview(ticket,u.href,prepared,format);
      return res.json({
        title:prepared.filename || (soundPage?"Audio de TikTok":"Video de TikTok"),
        creator:"TikTok",
        duration:null,
        thumbnail:null,
        extractor:"Cobalt",
        engine:"cobalt",
        ticket,
        defaultFormat:format
      });
    } catch(cobaltError) {
      console.warn("Cobalt no pudo verificar TikTok; se probará yt-dlp:",cobaltError.message);
    }
  }

  try {
    const raw=await runYtDlp(["--dump-single-json","--skip-download","--no-warnings","--no-playlist",u.href],120000);
    const data=JSON.parse(raw);
    res.json({
      title:data.title || "Contenido multimedia",
      creator:data.uploader || data.channel || "",
      duration:Number(data.duration)||null,
      thumbnail:data.thumbnail || null,
      extractor:data.extractor_key || "",
      engine:"yt-dlp",
      formats:(data.formats||[]).filter(f=>f.vcodec!=="none").slice(-12).map(f=>({format_id:f.format_id,ext:f.ext,height:f.height||null,filesize:f.filesize||f.filesize_approx||null,hasAudio:f.acodec!=="none"}))
    });
  } catch(e) {
    if (isCobaltSupported(u)) {
      try {
        const prepared=await requestCobalt(u.href,"video");
        const ticket=crypto.randomUUID();
        rememberCobaltPreview(ticket,u.href,prepared,"video");
        return res.json({
          title:prepared.filename || "Contenido compatible con motor alternativo",
          creator:platformName(u),
          duration:null,
          thumbnail:null,
          extractor:"Cobalt",
          engine:"cobalt",
          ticket
        });
      } catch(altError) {
        console.error("También falló Cobalt al analizar:",altError.message);
        return res.status(422).json({
          error:"Ningún motor pudo analizar este enlace. Puede requerir acceso, estar bloqueado o no ser un tipo de contenido compatible.",
          detail:(e.message+" | Motor alternativo: "+altError.message).slice(0,500)
        });
      }
    }
    console.error("Error analizando enlace:",e.message);
    res.status(422).json({error:"No se pudo obtener información. El contenido puede ser privado, estar eliminado o requerir acceso que esta versión no tiene.",detail:e.message.slice(0,350)});
  }
});

app.post("/api/cancel", (req,res) => {
  const jobId=String(req.body?.jobId||"");
  const child=activeJobs.get(jobId);
  if(child){child.kill("SIGTERM"); return res.json({ok:true,cancelled:true});}
  const controller=activeCobaltJobs.get(jobId);
  if(controller){controller.abort(); return res.json({ok:true,cancelled:true});}
  return res.json({ok:true,cancelled:false});
});

app.post("/api/download", async (req,res) => {
  const u=validUrl(req.body?.url);
  if(!u) return res.status(400).json({error:"Enlace no válido o plataforma no admitida."});
  if(activeDownloads>=2) return res.status(429).json({error:"Hay dos descargas en curso. Inténtalo en unos minutos."});
  activeDownloads++;
  const jobId=String(req.get("X-Download-Job")||"").slice(0,120);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"descarga-viral-"));
  try {
    const format=String(req.body?.format||"video");
    const engine=String(req.body?.engine||"yt-dlp");
    console.info("Solicitud de descarga recibida:",format==="audio"?"audio":"video","motor:",engine);
    const ticket=String(req.body?.ticket||"");
    let cobaltResult=null;

    if (engine==="cobalt" && isCobaltSupported(u)) {
      const cached=cobaltPreviews.get(ticket);
      if (cached && cached.url===u.href && cached.format===format && Date.now()-cached.createdAt<4*60*1000) {
        cobaltResult=await downloadWithCobalt(u.href,format,dir,jobId||null,cached.data);
        cobaltPreviews.delete(ticket);
      } else {
        cobaltResult=await downloadWithCobalt(u.href,format,dir,jobId||null);
        if(ticket) cobaltPreviews.delete(ticket);
      }
    } else {
      const args=["--no-warnings","--no-playlist","--no-progress","--restrict-filenames","-o",path.join(dir,"media.%(ext)s")];
      if(format==="audio") args.push("-x","--audio-format","mp3","--audio-quality","0");
      else args.push("-f","bestvideo*+bestaudio/best","--merge-output-format","mp4");
      args.push(u.href);
      try {
        await runYtDlp(args,300000,jobId||null);
      } catch(primaryError) {
        if (!isCobaltSupported(u)) throw primaryError;
        console.warn("yt-dlp falló; probando Cobalt:",primaryError.message);
        cobaltResult=await downloadWithCobalt(u.href,format,dir,jobId||null);
      }
    }
    const names=fs.readdirSync(dir).filter(n=>!n.endsWith(".part") && !n.endsWith(".ytdl"));
    if(!names.length) throw new Error("El extractor no generó un archivo descargable.");
    const file=cobaltResult?.file || path.join(dir,names[0]);
    const ext=path.extname(cobaltResult?.filename || names[0]) || (format==="audio"?".mp3":".mp4");
    const downloadName="descarga-viral"+ext;
    let cleaned=false;
    const cleanup=()=>{
      if(cleaned) return;
      cleaned=true;
      fs.rmSync(dir,{recursive:true,force:true});
    };
    res.download(file,downloadName,(err)=>{
      cleanup();
      if(err) {
        console.error("Error enviando descarga:",err.message);
        if(!res.headersSent) res.status(500).json({error:"El archivo se preparó, pero falló el envío. Inténtalo otra vez."});
      }
    });
    res.on("close",cleanup);
  } catch(e) {
    console.error("Error preparando descarga:",e.message);
    fs.rmSync(dir,{recursive:true,force:true});
    if(!res.headersSent) res.status(422).json({error:"No se pudo descargar este contenido.",detail:e.message.slice(0,350)});
  } finally {
    activeDownloads--;
  }
});

app.get("/health",async(_req,res)=>{
  let cobalt=false;
  if(COBALT_API_URL) {
    try {
      const check=await fetch(COBALT_API_URL,{signal:AbortSignal.timeout(2500)});
      cobalt=check.ok;
    } catch {}
  }
  res.json({ok:true,service:"Descarga Viral",engines:{ytDlp:true,cobalt}});
});
app.listen(PORT,"0.0.0.0",()=>console.log("Descarga Viral escuchando en "+PORT));
