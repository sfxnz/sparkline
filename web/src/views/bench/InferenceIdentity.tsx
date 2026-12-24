import type { BenchRun } from '../../lib/types';
import { inferenceClients, inferenceModelLabel, inferenceRecipeText } from './model';

/** The measured endpoint on each client, including the exact recipe revision when known. */
export function InferenceIdentity({ run }: { run: BenchRun }) {
  const clients = inferenceClients(run).map((client) => ({
    node: client.node, engine: client.engine, model: inferenceModelLabel(client), recipe: inferenceRecipeText(run, client.node),
  }));
  const first = clients[0];
  // The table already lists every node. Repeat the identity per client only when the endpoints differ.
  const shown = first && clients.every((c) => c.model === first.model && c.engine === first.engine && c.recipe === first.recipe)
    ? [first] : clients;
  return (
    <span className="bench-inference-id">
      {shown.map(({ node, model, engine, recipe }) => (
        <span key={node}>
          {[shown.length > 1 ? node : null, engine, model].filter(Boolean).join(' · ')}
          {recipe ? <span className="bench-inference-id__recipe">{recipe}</span> : null}
        </span>
      ))}
    </span>
  );
}
