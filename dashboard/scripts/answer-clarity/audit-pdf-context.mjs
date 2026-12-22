// Compare the two routing policies with the same page text, current index
// format and prompt formatter. Text cost only, without invoking PDF OCR or a
// model. The exact source is kept in an isolated temporary document store.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getEncoding } from 'js-tiktoken';
import { hermesPromptText } from '../../src/lib/agent-runtime/hermes-prompt.ts';
import { pdfViewContext } from '../../src/lib/pdf-assistant.ts';
import { markGardenReading } from '../../src/lib/reader-markdown.ts';

const root=mkdtempSync(path.join(tmpdir(),'reader-cost-'));
process.env.BREADBOARD_DATA_DIR=root;
const { default:db }=await import('../../src/lib/db.ts');
try {
  const { prepareDocumentContext }=await import('../../src/lib/document-skills/turn.ts');
  const { readSkillFile, listSkillFiles }=await import('../../src/lib/document-skills/store.ts');
  const enc=getEncoding('o200k_base');
  db.prepare('INSERT INTO users(id,username,email,password_hash) VALUES(1,?,?,?)').run('local','reader@example.test','unused');
  const question='Which signal goes into the receiver?';
  const result=[];
  for (const [pageCount,pageNumber,lines] of [[15,12,15],[151,97,35],[1200,948,27]]) {
    const name='Signals.pdf';
    const body=Array.from({length:pageCount},(_,i)=>'[[Page '+(i+1)+']]\n'+
      (i===pageNumber-1 ? 'The receiver input is $u_i(t)$. ' : '')+
      ('A signal plot on slide '+(i+1)+' shows the measured signal. ').repeat(lines).trim()).join('\n\n');
    const source={type:'document',context:'pdf',format:'pdf',name,blobId:'doc_signals',text:markGardenReading(body,true)};
    const view=wholeDocument=>pdfViewContext({title:name,pageCount,pageNumber,pages:[pageNumber],wholeDocument,
      text:body.split('[[Page '+pageNumber+']]\n')[1].split('\n\n')[0]});
    const run=async wholeDocument=>{
      const prepared=await prepareDocumentContext({userId:1,question,attachments:[view(wholeDocument),source]});
      const wire=hermesPromptText(question,prepared.inlineAttachments)+'\n'+prepared.context;
      assert.equal(wire.split('u_i(t)').length,2);
      assert.doesNotMatch(wire,/breadboard:garden-markdown/);
      return {prepared,tokens:enc.encode(wire).length};
    };
    const broad=await run(true);
    const page=await run(false);
    const again=await run(false);
    const record=page.prepared.records[0];
    assert.equal(record.slug,again.prepared.records[0].slug);
    const files=listSkillFiles(record.slug).filter(f=>f.path.startsWith('source/'));
    const exact=files.map(f=>readSkillFile(record.slug,f.path)).join('');
    assert.equal(exact,body.replace(/^\[\[Page (\d+)\]\]$/gm,'## Page $1'));
    assert.ok(page.tokens<broad.tokens);
    result.push({pageCount,pageNumber,characters:body.length,exactParts:files.length,
      wholeDocumentTokens:broad.tokens,pageQuestionTokens:page.tokens});
  }
  console.log(JSON.stringify(result,null,2));
} finally {
  db.close();
  rmSync(root,{recursive:true,force:true});
}
