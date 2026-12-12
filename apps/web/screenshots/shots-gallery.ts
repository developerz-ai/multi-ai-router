// The page bin/shots writes beside its images: filter by word, changed or faulty; hover a changed
// shot to see the previous run in its place.

export interface ShotResult {
  readonly name: string
  readonly change: "new" | "same" | "changed" | "failed"
  readonly faults: readonly string[]
  readonly islands: readonly string[]
}

function figure(shot: ShotResult): string {
  const name = Bun.escapeHTML(shot.name)
  const faults = shot.faults.map((fault) => `<li>${Bun.escapeHTML(fault)}</li>`).join("")
  const before =
    shot.change === "changed"
      ? `<img class="before" src="baseline/${name}.png" alt="previous run">`
      : ""
  const image =
    shot.change === "failed"
      ? ""
      : `<a href="pages/${name}.png"><img loading="lazy" src="pages/${name}.png" alt="${name}">${before}</a>`
  const islands = shot.islands
    .map(
      (file) => `<a href="islands/${file}"><img loading="lazy" src="islands/${file}" alt=""></a>`,
    )
    .join("")
  return `<figure data-name="${name}" data-change="${shot.change}" data-faults="${shot.faults.length}">
<figcaption><b>${name}</b> <i>${shot.change}</i></figcaption>
${faults === "" ? "" : `<ul>${faults}</ul>`}
${image}
${islands === "" ? "" : `<details><summary>${shot.islands.length} islands</summary><div class="islands">${islands}</div></details>`}
</figure>`
}

export function galleryHtml(results: readonly ShotResult[]): string {
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Console shots</title>
<style>
:root{color-scheme:dark light;font:14px system-ui}
body{margin:0;padding:1rem}
header{position:sticky;top:0;z-index:1;display:flex;gap:1rem;align-items:center;padding:.5rem 0;background:Canvas}
input[type=search]{flex:1;font:inherit;padding:.4rem}
main{display:grid;grid-template-columns:repeat(auto-fill,minmax(420px,1fr));gap:1rem;align-items:start}
figure{margin:0;border:1px solid GrayText;border-radius:6px;padding:.5rem}
figure[hidden]{display:none}
figure>a{display:block;max-height:640px;overflow:auto}
img{max-width:100%;display:block}
/* One image at a time, in a box that keeps its height: the two can differ in length. */
figure>a:has(.before){height:640px}
.before,figure>a:hover img:has(+.before){display:none}
figure>a:hover .before{display:block}
[data-change=changed] i{color:orange}
ul{color:tomato;margin:.5rem 0;padding-left:1.2rem}
.islands{display:grid;gap:.5rem;margin-top:.5rem}
</style>
<header>
<input type="search" id="q" placeholder="accounts phone dark" autofocus>
<label><input type="checkbox" id="changed"> changed</label>
<label><input type="checkbox" id="faulty"> faults</label>
<span id="n"></span>
</header>
<main>${results.map(figure).join("\n")}</main>
<script>
const q=document.getElementById("q"),changed=document.getElementById("changed"),faulty=document.getElementById("faulty")
function apply(){
  const words=q.value.toLowerCase().split(/\\s+/).filter(Boolean)
  let shown=0
  for(const f of document.querySelectorAll("figure")){
    f.hidden=!words.every(w=>f.dataset.name.includes(w))||(changed.checked&&f.dataset.change==="same")||(faulty.checked&&f.dataset.faults==="0")
    if(!f.hidden)shown++
  }
  document.getElementById("n").textContent=shown+" shown"
}
for(const c of [q,changed,faulty])c.addEventListener("input",apply)
apply()
</script></html>
`
}
