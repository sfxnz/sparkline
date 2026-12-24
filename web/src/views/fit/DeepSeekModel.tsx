import { useState } from 'react';
import { Link } from 'wouter';
import { Panel } from '../../design/components/Panel';
import { Select } from '../../design/components/Select';
import type { DeepSeekLaunch } from '../../lib/types';
import { CodingPlanner } from './CodingPlanner';
import { EXL3 } from './deepseekSource';

export function DeepSeekModel() {
  const [configuration, set] = useState<DeepSeekLaunch['configuration']>('auto');
  const [slots, setSlots] = useState<4 | 16>(16);
  const launch: DeepSeekLaunch = {
    model: EXL3, engine: 'vllm-e23-1214', configuration, ...(slots === 4 ? { scheduler_slots: slots } : {}),
  };
  return (
    <>
      <Panel title="DeepSeek V4.1 Flash 1214 · vLLM" subtitle="EXL3 2.78 bpw · e23 · Two GB10 Sparks · TP2" className="coding-plan">
        <div className="coding-profile">
          <div className="coding-profile__info">
            <label htmlFor="deepseek-cache">Cache and prefill per Spark
              <Select id="deepseek-cache" value={configuration} onChange={(e) => { set(e.target.value as DeepSeekLaunch['configuration']); }}>
                <option value="auto">Compare all four configurations</option>
                <option value="6g-8192">6 GiB KV · 8,192 tokens</option>
                <option value="6g-4096">6 GiB KV · 4,096 tokens</option>
                <option value="5g-4096">5 GiB KV · 4,096 tokens</option>
                <option value="4g-4096">4 GiB KV · 4,096 tokens</option>
              </Select>
            </label>
            <label htmlFor="deepseek-slots">Scheduler slots
              <Select id="deepseek-slots" value={slots} onChange={(e) => { setSlots(e.target.value === '4' ? 4 : 16); }}>
                <option value="16">16 · Compare up to 8 agents</option>
                <option value="4">4 · Public recipe limit</option>
              </Select>
            </label>
          </div>
          <p>The <a href={'https://huggingface.co/' + EXL3} target="_blank" rel="noreferrer">EXL3 model</a> keeps Engram tables on NVMe. These text-only projections use measured startup and prefill memory, packed FP8 cache, and a 500,000-token limit. The public recipe defaults to four slots. Testing more agents requires changing that limit.</p>
          <p>For original weights, other engines or different settings, use <Link href="/fit?profile=1">engine limits</Link>. Already loaded? <Link href="/benchmarks/coding">Check the running server</Link>.</p>
        </div>
      </Panel>
      <CodingPlanner source={{ launch }} label="DeepSeek 1214 · EXL3 on vLLM" />
    </>
  );
}
