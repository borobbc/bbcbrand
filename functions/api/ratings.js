import { ORDER, json } from '../../lib/common.js';

export async function onRequestPost({request,env}){
  if(!request.headers.get('content-type')?.startsWith('application/json'))return json({},415);
  const data=await request.json().catch(()=>null);
  if(!data||!/^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(data.voter))return json({},400);
  const {voter,color,score}=data;
  const updating=color!==undefined||score!==undefined;
  if(updating&&(!ORDER.includes(color)||!Number.isInteger(score)||score<1||score>5))return json({},400);
  const db=env.DB;
  await db.prepare('CREATE TABLE IF NOT EXISTS ratings (color TEXT, voter TEXT, score INTEGER CHECK(score BETWEEN 1 AND 5), PRIMARY KEY(color,voter))').run();
  const statements=[];
  if(updating)statements.push(db.prepare('INSERT INTO ratings(color,voter,score) VALUES(?,?,?) ON CONFLICT(color,voter) DO UPDATE SET score=excluded.score').bind(color,voter,score));
  statements.push(db.prepare('SELECT color,score,count(*) AS n,max(voter=?) AS mine FROM ratings GROUP BY color,score').bind(voter));
  const rows=(await db.batch(statements)).at(-1).results;
  const result=Object.fromEntries(ORDER.map(k=>[k,{mine:0,counts:[0,0,0,0,0]}]));
  for(const row of rows){
    result[row.color].counts[row.score-1]=row.n;
    if(row.mine)result[row.color].mine=row.score;
  }
  return json(result);
}
