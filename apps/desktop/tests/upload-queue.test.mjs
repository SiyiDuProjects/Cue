import test from 'node:test';
import assert from 'node:assert/strict';
import {UploadQueue} from '../../../packages/chat-ui/upload-queue.mjs';
const tick=()=>new Promise(r=>setImmediate(r));
test('three captures queue sequentially and answer waits for every upload',async()=>{
 const pending=[],saved=[],changes=[];
 const q=new UploadQueue(shot=>new Promise(resolve=>pending.push(()=>resolve({id:shot.request_id}))),image=>saved.push(image.id),(n,e)=>changes.push([n,e]));
 q.add({request_id:'one'});q.add({request_id:'two'});q.add({request_id:'three'});
 let answered=false;const answer=q.wait().then(()=>{answered=true});assert.equal(pending.length,1);assert(!answered);
 pending.shift()();await tick();assert.equal(pending.length,1);assert(!answered);
 pending.shift()();await tick();assert(!answered);pending.shift()();await answer;
 assert.deepEqual(saved,['one','two','three']);assert.deepEqual(changes.at(-1),[0,'']);
});
test('failed upload retains the original and stable id, blocks answer, retries explicitly',async()=>{
 let fail=true;const seen=[];const original={request_id:'fixed',image_data:'original'};
 const q=new UploadQueue(async shot=>{seen.push(shot);if(fail)throw Error('offline');return {id:shot.request_id}},()=>{},()=>{});
 q.add(original);await assert.rejects(q.wait(),/原图已保留/);assert.equal(q.items[0],original);
 await tick();assert.equal(seen.length,1);fail=false;q.retry();await q.wait();assert.equal(seen[1],original);assert.equal(q.items.length,0);
});

test("an arrival or explicit retry on any drain microtask preserves FIFO progress", async () => {
  for (const failFirst of [false, true])
    for (let gap = 0; gap <= 4; gap++) {
      let release;
      const first = new Promise((resolve) => {
        release = resolve;
      });
      const saved = [],
        attempts = [];
      const q = new UploadQueue(
        async (shot) => {
          attempts.push(shot.request_id);
          if (attempts.length === 1) {
            await first;
            if (failFirst) throw Error("offline");
          }
          return { id: shot.request_id };
        },
        (image) => saved.push(image.id),
        () => {},
      );
      q.add({ request_id: "one" });
      release();
      for (let i = 0; i < gap; i++) await Promise.resolve();
      q.add({ request_id: "two" });
      if (failFirst) {
        for (let i = 0; i < 8 && !q.error; i++) await Promise.resolve();
        assert.match(q.error, /offline/);
        q.retry();
      }
      await q.wait();
      assert.deepEqual(
        saved,
        ["one", "two"],
        JSON.stringify({ failFirst, gap }),
      );
      assert.deepEqual(attempts, failFirst ? ["one", "one", "two"] : saved);
    }
});

test("only an exact upload receipt releases the head original", async () => {
  for (const id of ["next", "", null, undefined]) {
    let correct = false;
    const saved = [];
    const queue = new UploadQueue(
      async (shot) => ({ id: correct ? shot.request_id : id }),
      (image) => saved.push(image.id),
      () => {},
    );
    queue.add({ request_id: "first" });
    queue.add({ request_id: "next" });
    await assert.rejects(queue.wait(), /结果未确认/);
    assert.deepEqual(saved, []);
    assert.deepEqual(
      queue.items.map((s) => s.request_id),
      ["first", "next"],
    );
    correct = true;
    queue.retry();
    await queue.wait();
    assert.deepEqual(saved, ["first", "next"]);
  }
});
