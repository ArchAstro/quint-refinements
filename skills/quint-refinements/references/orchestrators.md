# Orchestrators

An orchestrator is one production function that runs several other production functions in order: settle a payment (check for a replay, lock the account, post to the ledger, then refresh caches), close a billing period (claim, issue the invoice, record it), or renew leases (renew, adopt, read, reclaim). Each of those calls usually matches an action the model already has.

Each sub-function can pass its own refinement while the orchestrator still skips one of them, calls them in another order, or does part of the work itself. This page is how to check both: each step, and the order the orchestrator runs them in.

## 1. Pick the shape

Answer one question per step boundary: can anything happen between the two steps that changes the outcome? That means a crash, a second caller, a retry, or a reply that never arrives.

| Between the steps | Model | Implementation side |
|---|---|---|
| Nothing can happen: one database transaction, or pure code | One action whose body combines the steps | One method. The sub-steps are not checked one by one |
| Nothing can happen, but the in-between state is worth comparing | Separate actions plus `@primitive orchestrate = [a, b, c]` | One call that returns one snapshot after each action ([guide](https://github.com/ArchAstro/quint-refinements/blob/main/docs/guides/one-command-many-actions.md)) |
| A crash, a retry or a second caller can get in | Separate actions, with a `crash` action and the second caller in the model | The real orchestrator, paused between steps (section 3) |

1. Put an action boundary wherever production commits or sends a request. A transaction commit, a network request and a message send are each a boundary.
2. `@primitive` says the steps cannot be interrupted. Do not use it to make a crash window disappear ([modeling.md](modeling.md) section 3).
3. A combined action checks only the state before and after it. The orchestrator can skip a sub-call, or do its work inline, and still pass. Use it only when the sub-functions are checked somewhere else.

## 2. Reuse the sub-model, do not copy it

When a sub-function already has a model, the orchestrator's model imports it and calls its action. Do not write a second version of the action.

```quint
module settlement {
  // ledger.qnt declares `var books` and `action post(entries)`.
  import ledger.* from "./ledger"

  var settling: Settling

  action postDrawdown(call: Call): bool = all {
    settling.phase.get(call) == Allocated,
    post(drawdownEntries(settling, call)),
    settling' = {
      ...settling,
      phase: settling.phase.set(call, Posted),
      calls: settling.calls.append({ fn: "post", call: call }),
    },
  }
}
```

1. The sub-function's action then has one definition, checked once on its own and once inside the orchestrator.
2. Give each module's state its own variable name. Two `var state` declarations collide once imported with `.*`.
3. Run `compile` on the composed model before writing an adapter for it. An imported action used inside another action is inlined into that action's obligations, and must stay inside the runtime vocabulary like any other ([modeling.md](modeling.md) section 3).
4. Name the state the sub-model owns, and leave writes to it to the sub-model's actions. An orchestrator action that writes that state directly is the model doing the sub-function's job, the same mistake section 4 catches in code.

## 3. Drive the real orchestrator

Pause the real orchestrator between steps. Do not call the sub-functions one by one from the adapter: then the test is doing the ordering, not the orchestrator.

| Runtime | Pause point | Nothing added to production by |
|---|---|---|
| Async code (Rust, TypeScript) | Each request the orchestrator sends through an injected client or trait. The test drives the orchestrator's future itself, and a request with no scripted answer leaves it pending | A test implementation of the client trait |
| Database code | After each SQL statement, through the database library's instrumentation hook | The library's own hook ([adapters.md](adapters.md) section 7) |
| BEAM (Elixir, Erlang) | The query-telemetry event, or a call trace on the sub-function | `:telemetry` handlers, `:erlang.trace_pattern` |
| Synchronous code with no boundary | None | Move the sub-call behind an interface first, without changing behavior |

1. The model's next action decides which caller moves and what the sub-call answers. One action should be one pause point.
2. After each action, wait until the orchestrator is paused again or has returned, then take the snapshot.
3. A step that a second machine takes while a request is pending is an action of that other machine. That's how the model interleaves with the orchestrator.

## 4. Prove the sub-call ran

The snapshot also has to show that the orchestrator made the sub-call, with the arguments the model expects. Matching end state alone isn't enough.

1. Record each sub-call at the boundary: name, arguments, result. Use a wrapper that forwards to the real implementation, or a call trace. Do not use a fake that answers in place of the real sub-function unless that sub-function is the remote side the model describes.
2. Put the record in the snapshot as an observed field (for example, a per-caller list of calls) and have the model assign the same list. The checker then names the action whose sub-call is missing, extra, out of order or has wrong arguments.
3. Fail the step on any sub-call the harness doesn't recognise, as with SQL statements. A new call can't then go unnoticed.

A missing sub-call then fails as an `assign state diverged` at the calls field, naming the action that should have made it.

## 5. The same orchestrator in each language

One example, in Rust, Go, TypeScript and Elixir. `settle(call)` runs three sub-calls, and each one commits on its own: `accounts.reserve`, `ledger.post`, `store.markSettled`. The model has one action per sub-call (`reserve`, `postDrawdown`, `markSettled`) and a `crash`. Each action records `{ fn, call }` in `settling.calls` (section 2).

Each example has the same three parts:

1. **A recording wrapper** around each real sub-function. It waits for its turn, calls the real function, then records the call.
2. **`advance(call)`.** One model action. It lets that call's run make one sub-call, then waits until the run is waiting for its next turn or has returned. The first action for a call starts its run.
3. **`snapshot`.** It reads the stored rows and the recorded calls.

Each call gets its own run and its own gate, so the model can interleave two calls. Because a run pauses *before* each sub-call, the last action lets it finish and return; no run is left parked after its last step.

Production names (`Settler`, `Ledger`, `CallId`, `Db`) are placeholders. The binding calls (`RuntimeValue`, `Evidence`, the generated method names) are the real API. The examples show one wrapper; give every sub-function the same one, so no call can skip the log.

### Rust

The orchestrator takes its sub-functions as traits. The adapter runs each `settle` as a task on a runtime it owns, and blocks the synchronous generated methods on it.

```rust
/// One per run. Shared by that run's wrappers.
#[derive(Clone)]
struct Gate {
    calls: Arc<Mutex<Vec<SubCall>>>, // one log for every run
    waiting: mpsc::UnboundedSender<()>,
    turn: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<()>>>,
}

impl Gate {
    async fn take_turn(&self) {
        let _ = self.waiting.send(());
        // The pause point. A closed channel means the adapter dropped this run:
        // never make the sub-call.
        if self.turn.lock().await.recv().await.is_none() {
            std::future::pending::<()>().await;
        }
    }

    fn record(&self, call: SubCall) {
        self.calls.lock().unwrap().push(call);
    }
}

/// The real ledger, recorded. `Accounts` and `Store` get the same wrapper.
struct RecordedLedger<L> { real: L, gate: Gate }

impl<L: Ledger> Ledger for RecordedLedger<L> {
    async fn post(&self, call: &CallId, entries: Vec<Entry>) -> Result<(), LedgerError> {
        self.gate.take_turn().await;
        let result = self.real.post(call, entries).await;
        self.gate.record(SubCall::new("post", call));
        result
    }
}

struct Run {
    turn: mpsc::UnboundedSender<()>,
    waiting: mpsc::UnboundedReceiver<()>,
    task: JoinHandle<Result<(), SettleError>>,
}

struct Harness {
    runtime: tokio::runtime::Runtime,
    db: Db,
    calls: Arc<Mutex<Vec<SubCall>>>,
    runs: BTreeMap<CallId, Run>,
}

impl Harness {
    /// Starts `settle(call)` and waits until it is waiting to make its first sub-call.
    fn start(&self, call: CallId) -> Result<Run, String> {
        let (waiting_tx, mut waiting) = mpsc::unbounded_channel();
        let (turn, turn_rx) = mpsc::unbounded_channel();
        let gate = Gate {
            calls: self.calls.clone(),
            waiting: waiting_tx,
            turn: Arc::new(tokio::sync::Mutex::new(turn_rx)),
        };
        let settler = Settler::new(
            RecordedAccounts { real: self.db.accounts(), gate: gate.clone() },
            RecordedLedger { real: self.db.ledger(), gate: gate.clone() },
            RecordedStore { real: self.db.store(), gate },
        );
        let task = self.runtime.spawn(async move { settler.settle(&call).await });
        // None: every sender is gone, so settle returned without a sub-call.
        if self.runtime.block_on(waiting.recv()).is_none() {
            let joined = self.runtime.block_on(task);
            return Err(format!("settle returned before its first sub-call: {joined:?}"));
        }
        Ok(Run { turn, waiting, task })
    }

    fn advance(&mut self, call: CallId) -> Result<(), String> {
        if !self.runs.contains_key(&call) {
            let run = self.start(call.clone())?;
            self.runs.insert(call.clone(), run);
        }
        let Harness { runtime, runs, .. } = self;
        let run = runs.get_mut(&call).unwrap();
        run.turn.send(()).map_err(|_| format!("settle({call:?}) already returned"))?;
        let returned = runtime.block_on(async {
            tokio::select! {
                Some(()) = run.waiting.recv() => None,
                joined = &mut run.task => Some(joined),
            }
        });
        let Some(joined) = returned else { return Ok(()) };
        runs.remove(&call);
        joined.map_err(|error| error.to_string())?.map_err(|error| error.to_string())
    }
}

impl Implementation for Harness {
    type Evidence = Snapshot;

    fn reserve(&mut self, arguments: &[RuntimeValue]) -> Result<(), String> {
        let [RuntimeValue::Text(call)] = arguments else {
            return Err(format!("reserve expects one call id: {arguments:?}"));
        };
        self.advance(self.db.call_id(call))
    }
    // post_drawdown and mark_settled are the same.

    fn crash(&mut self, _arguments: &[RuntimeValue]) -> Result<(), String> {
        // Cancels every run at the gate it is waiting on, before its next
        // sub-call. What it committed stays committed.
        for (_, run) in std::mem::take(&mut self.runs) {
            run.task.abort();
        }
        Ok(())
    }

    fn snapshot(&self) -> Snapshot {
        Snapshot { rows: self.db.read_settlements(), calls: self.calls.lock().unwrap().clone() }
    }
    // from_initial_state builds the database rows and an empty call log.
}

/// The generated trait requires `Clone` on the snapshot type.
#[derive(Clone)]
struct Snapshot { rows: Settlements, calls: Vec<SubCall> }

impl NormalizedRuntimeEvidence for Snapshot {
    fn resolve_name(&self, name: &str) -> Result<RuntimeValue, String> {
        match name {
            "settling" => Ok(RuntimeValue::Record(BTreeMap::from([
                ("phase".to_owned(), self.rows.phases()),
                ("calls".to_owned(), RuntimeValue::List(self.calls.iter().map(SubCall::value).collect())),
            ]))),
            "books" => Ok(self.rows.books()),
            other => Err(format!("unknown model name {other}")),
        }
    }

    fn resolve_call(&self, _operator: &str, _arguments: &[RuntimeValue]) -> Option<Result<RuntimeValue, String>> {
        None
    }
}
```

1. `runtime.spawn` needs a `Send` future. If the orchestrator's is not, run it on a `tokio::task::LocalSet` instead.
2. `abort` cancels a run at the await it is parked on, which is the gate. It cannot stop a run partway through a sub-call.

### Go

The Go binding has no async runner, and a goroutine cannot be killed. Run each `Settle` in a goroutine and pause it on channels.

```go
type callLog struct {
	mu    sync.Mutex
	calls []subCall
}

func (l *callLog) record(call subCall) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.calls = append(l.calls, call)
}

// gate is one per run.
type gate struct {
	log     *callLog      // shared by every run
	waiting chan struct{} // the run sends before each sub-call
	turn    chan struct{} // the adapter sends to let it make one
}

func (g *gate) takeTurn() {
	g.waiting <- struct{}{}
	<-g.turn // the pause point
}

// recordedLedger is the real ledger, recorded. Accounts and Store get the same wrapper.
type recordedLedger struct {
	real Ledger
	gate *gate
}

func (l recordedLedger) Post(ctx context.Context, call CallID, entries []Entry) error {
	l.gate.takeTurn()
	err := l.real.Post(ctx, call, entries)
	l.gate.log.record(subCall{Fn: "post", Call: call})
	return err
}

type run struct {
	gate *gate
	done chan error
}

// await waits until the run is waiting for its next turn, or has returned.
func (r *run) await() (returned bool, err error) {
	select {
	case <-r.gate.waiting:
		return false, nil
	case err := <-r.done:
		return true, err
	}
}

type harness struct {
	db   *sql.DB
	log  *callLog
	runs map[CallID]*run
}

func (h *harness) start(call CallID) (*run, error) {
	g := &gate{log: h.log, waiting: make(chan struct{}), turn: make(chan struct{})}
	r := &run{gate: g, done: make(chan error, 1)}
	settler := NewSettler(
		recordedAccounts{real: NewAccounts(h.db), gate: g},
		recordedLedger{real: NewLedger(h.db), gate: g},
		recordedStore{real: NewStore(h.db), gate: g},
	)
	go func() { r.done <- settler.Settle(context.Background(), call) }()
	if returned, err := r.await(); returned {
		return nil, fmt.Errorf("settle(%s) returned before its first sub-call: %v", call, err)
	}
	return r, nil
}

func (h *harness) advance(call CallID) error {
	r, ok := h.runs[call]
	if !ok {
		var err error
		if r, err = h.start(call); err != nil {
			return err
		}
		h.runs[call] = r
	}
	r.gate.turn <- struct{}{}
	returned, err := r.await()
	if returned {
		delete(h.runs, call)
	}
	return err
}

func (h *harness) Reserve(arguments []refinements.RuntimeValue) error {
	if len(arguments) != 1 {
		return fmt.Errorf("reserve expects one call id: %v", arguments)
	}
	call, ok := arguments[0].(refinements.Text)
	if !ok {
		return fmt.Errorf("reserve expects a text call id: %v", arguments)
	}
	return h.advance(CallID(call))
}

// PostDrawdown and MarkSettled are the same.

// Crash leaves every run's goroutine blocked on its turn channel, which
// nothing will send on again. To the database that is a crash before the
// run's next sub-call.
func (h *harness) Crash([]refinements.RuntimeValue) error {
	h.runs = map[CallID]*run{}
	return nil
}

func (h *harness) Snapshot() refinements.Evidence {
	h.log.mu.Lock()
	defer h.log.mu.Unlock()
	return snapshot{rows: readSettlements(h.db), calls: append([]subCall(nil), h.log.calls...)}
}

func (s snapshot) ResolveName(name string) (refinements.RuntimeValue, error) {
	switch name {
	case "settling":
		calls := make(refinements.List, len(s.calls))
		for i, call := range s.calls {
			calls[i] = refinements.Record{"fn": refinements.Text(call.Fn), "call": refinements.Text(call.Call)}
		}
		return refinements.Record{"phase": s.rows.phases(), "calls": calls}, nil
	case "books":
		return s.rows.books(), nil
	}
	return nil, fmt.Errorf("unknown model name %s", name)
}

func (snapshot) ResolveCall(string, []refinements.RuntimeValue) (refinements.RuntimeValue, bool, error) {
	return nil, false, nil
}
```

1. Blocked goroutines from crashed or unfinished runs stay until the process exits. Run long suites in a subprocess per package, as `go test` does.
2. A crash inside a transaction needs the transaction's connection closed, not a blocked goroutine. Use the stepped-connection setup in [adapters.md](adapters.md) section 7.

### TypeScript

Use the async runner: the generated `refineAll` accepts methods that return promises (`MaybeAsync<Implementation>`). The code avoids constructor parameter properties, which Node's type stripping and the repo's `erasableSyntaxOnly` reject.

```ts
import { asText, list, record, text, type Evidence, type RuntimeValue } from "quint-refinements/runtime";

/** One per run. */
class Gate {
  private onWaiting = () => {};
  private onTurn = () => {};
  private readonly log: SubCall[];

  constructor(log: SubCall[]) {
    this.log = log;
  }

  /** Call before letting the run move, so its next wait cannot be missed. */
  nextWait(): Promise<void> {
    return new Promise((resolve) => (this.onWaiting = resolve));
  }

  giveTurn(): void {
    this.onTurn();
  }

  async takeTurn(): Promise<void> {
    const turn = new Promise<void>((resolve) => (this.onTurn = resolve));
    this.onWaiting();
    await turn; // the pause point
  }

  record(call: SubCall): void {
    this.log.push(call);
  }
}

/** The real ledger, recorded. Accounts and Store get the same wrapper. */
function recordedLedger(real: Ledger, gate: Gate): Ledger {
  return {
    async post(call, entries) {
      await gate.takeTurn();
      await real.post(call, entries);
      gate.record({ fn: "post", call });
    },
  };
}

type Run = { gate: Gate; done: Promise<void> };

/** True if the run returned; false if it is waiting for its next turn. */
function returned(run: Run, wait: Promise<void>): Promise<boolean> {
  return Promise.race([wait.then(() => false), run.done.then(() => true)]);
}

class Harness {
  private readonly calls: SubCall[] = [];
  private runs = new Map<string, Run>();
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  private async start(call: string): Promise<Run> {
    const gate = new Gate(this.calls);
    const first = gate.nextWait();
    const run = {
      gate,
      done: new Settler({
        accounts: recordedAccounts(new Accounts(this.db), gate),
        ledger: recordedLedger(new Ledger(this.db), gate),
        store: recordedStore(new Store(this.db), gate),
      }).settle(call),
    };
    if (await returned(run, first)) throw new Error(`settle(${call}) returned before its first sub-call`);
    return run;
  }

  private async advance(call: string): Promise<void> {
    let run = this.runs.get(call);
    if (!run) {
      run = await this.start(call);
      this.runs.set(call, run);
    }
    const next = run.gate.nextWait();
    run.gate.giveTurn();
    const done = await returned(run, next).catch((error) => {
      this.runs.delete(call);
      throw error;
    });
    if (done) this.runs.delete(call);
  }

  reserve(args: readonly RuntimeValue[]): Promise<void> {
    if (args.length !== 1) throw new Error(`reserve expects one call id, got ${args.length} arguments`);
    return this.advance(asText(args[0]));
  }
  // postDrawdown and markSettled are the same.

  /** Every run's promise stays pending on a turn that nothing will give. */
  crash(): void {
    this.runs = new Map();
  }

  snapshot(): Evidence {
    const rows = readSettlements(this.db);
    const calls = list(this.calls.map((c) => record({ fn: text(c.fn), call: text(c.call) })));
    return {
      resolveName: (name) =>
        name === "settling" ? record({ phase: rows.phases(), calls })
        : name === "books" ? rows.books()
        : undefined,
    };
  }
}
```

A crashed run's promise stays pending for the rest of the process. Keep scenarios in one process short, or run each in a worker.

### Elixir

The Elixir runner calls each callback and waits for it to return; there is no async form. Run each `settle` in a supervised task. Pause it with an Ecto telemetry handler and record its sub-calls with a call trace. Production code is unchanged.

The pause point is the `"begin"` of each sub-call's transaction: Ecto reports it after the statement runs, so the run is paused with an empty transaction open. The task needs its own connection, not the SQL sandbox's per-test transaction (see the notes).

```elixir
defmodule Settlement.Refinement do
  @behaviour Settlement.GeneratedRefinement.Implementation

  alias QuintRefinements.{Access, Evidence, Value}

  @tasks Settlement.RefinementTasks # a Task.Supervisor the test starts
  @sub_calls [{Accounts, :reserve, 1}, {Ledger, :post, 2}, {Store, :mark_settled, 1}]
  # The model's name for each traced function.
  @model_names %{reserve: "reserve", post: "post", mark_settled: "markSettled"}
  @statements ~w(commit rollback) ++ Settlement.known_statements()

  defstruct runs: %{}, pending: %{}, calls: []

  # Pause point: Ecto runs the handler in the process that ran the statement.
  # Only run tasks carry :refinement_harness, so other callers are not paused.
  def pause_after_statement(_event, _measurements, %{query: sql}, _config) do
    if harness = Process.get(:refinement_harness) do
      send(harness, {:statement, self(), sql})

      receive do
        :continue -> :ok
      end
    end
  end

  @impl true
  def from_initial_state(initial) do
    # Runs left waiting by the previous scenario hold a connection each.
    for pid <- Task.Supervisor.children(@tasks), do: Task.Supervisor.terminate_child(@tasks, pid)
    Settlement.Fixture.insert!(initial)

    :telemetry.detach("settle-gate")
    :telemetry.attach("settle-gate", [:my_app, :repo, :query], &__MODULE__.pause_after_statement/4, nil)

    # trace_pattern matches only loaded modules, and mix test loads them lazily.
    for {module, _fun, _arity} = mfa <- @sub_calls do
      Code.ensure_loaded!(module)
      1 = :erlang.trace_pattern(mfa, [{:_, [], [{:return_trace}]}], [:local])
    end

    %__MODULE__{}
  end

  @impl true
  def reserve(impl, [call]), do: advance(impl, Access.as_text(call))
  # post_drawdown/2 and mark_settled/2 are the same.

  @impl true
  def crash(impl, _arguments) do
    # Kills every run where it waits, just after a BEGIN. Its connection closes
    # and that transaction rolls back.
    for {_call, task} <- impl.runs do
      Process.exit(task.pid, :kill)
      Process.demonitor(task.ref, [:flush])
    end

    %{impl | runs: %{}}
  end

  @impl true
  def snapshot(%__MODULE__{calls: calls}) do
    rows = Settlement.Fixture.read_settlements()

    Evidence.new(fn
      "settling" -> Value.record(phase: rows.phases, calls: Value.list(calls))
      "books" -> rows.books
      _other -> nil
    end)
  end

  # One model action: let call's run make one sub-call, then wait until it
  # opens its next transaction or returns.
  defp advance(impl, call) do
    {task, impl} = ensure_started(impl, call)
    send(task.pid, :continue)
    await_turn(impl, call, task)
  end

  defp ensure_started(%__MODULE__{runs: runs} = impl, call) when is_map_key(runs, call),
    do: {runs[call], impl}

  defp ensure_started(impl, call) do
    harness = self()

    task =
      Task.Supervisor.async_nolink(@tasks, fn ->
        Process.put(:refinement_harness, harness)

        receive do
          :go -> Settlement.settle(call)
        end
      end)

    :erlang.trace(task.pid, true, [:call])
    send(task.pid, :go)
    impl = await_turn(%{impl | runs: Map.put(impl.runs, call, task)}, call, task)

    Map.has_key?(impl.runs, call) or
      raise QuintRefinements.Error, message: "settle(#{call}) returned before its first sub-call"

    {task, impl}
  end

  defp await_turn(impl, call, %Task{pid: pid, ref: ref} = task) do
    receive do
      {:statement, ^pid, "begin"} ->
        collect_calls(impl, pid)

      {:statement, ^pid, sql} ->
        sql in @statements or raise QuintRefinements.Error, message: "unknown statement #{sql}"
        send(pid, :continue)
        await_turn(impl, call, task)

      {^ref, result} ->
        Process.demonitor(ref, [:flush])
        impl = collect_calls(%{impl | runs: Map.delete(impl.runs, call)}, pid)
        # settle/1 returns :ok or {:error, reason}.
        result == :ok or raise QuintRefinements.Error, message: "settle(#{call}) returned #{inspect(result)}"
        impl

      {:DOWN, ^ref, :process, ^pid, reason} ->
        raise QuintRefinements.Error, message: "settle(#{call}) exited: #{inspect(reason)}"
    end
  end

  # Waits until every trace message from the run has arrived (this works after
  # the run has exited too), then moves the finished calls into the log.
  defp collect_calls(impl, pid) do
    ref = :erlang.trace_delivered(pid)

    receive do
      {:trace_delivered, ^pid, ^ref} -> :ok
    end

    drain(impl)
  end

  # A call is recorded when it returns, with the arguments it was called with.
  # A call that has started but not returned stays pending.
  defp drain(impl) do
    receive do
      {:trace, pid, :call, {_module, _fun, args}} ->
        drain(%{impl | pending: Map.update(impl.pending, pid, [args], &[args | &1])})

      {:trace, pid, :return_from, {_module, fun, _arity}, _result} ->
        [[call | _] | rest] = Map.fetch!(impl.pending, pid)
        recorded = Value.record(fn: Value.text(Map.fetch!(@model_names, fun)), call: Value.text(call))
        drain(%{impl | pending: Map.put(impl.pending, pid, rest), calls: impl.calls ++ [recorded]})
    after
      0 -> impl
    end
  end
end
```

1. A call trace and a telemetry handler are global. Run these tests with `async: false`, start the `Task.Supervisor` with `start_supervised!`, and detach the handler in `on_exit`.
2. The SQL sandbox's per-test transaction would hide the commits these runs make. Use the stepped-connection setup in [adapters.md](adapters.md) section 7.
3. A statement outside a transaction commits by itself and has no `"begin"`. If a sub-call issues one, wrap that sub-call in a transaction or pause on that statement too.
4. Each waiting run holds a pooled connection with an empty transaction open, and `snapshot` reads through the same pool. Set the repo's `pool_size` above the most runs a scenario keeps waiting at once, plus one.
5. A sub-call that raises sends `:exception_from`, not `:return_from`, and stays pending. The run's `:DOWN` then fails the step.

## 6. When the steps can only be driven from the pure core

Sometimes only the pure decision functions can be driven step by step. Then run every scenario twice and compare the two replays:

1. **Step replay.** One model action, one call to the production decision function for that step. This checks each decision.
2. **Whole replay.** The real orchestrator, called once. Each model action becomes the scripted answer to one of its requests (section 3). This checks the order the orchestrator runs them in.
3. Whenever no orchestrator call is in flight, compare the stored state of the two replays field by field. Leave out bookkeeping that only the step replay has (phase counters, step numbers), and list what you left out.

The step replay alone shows that each decision is right, not that the orchestrator makes them in the right order. Name the replay that covers the order in the write-up.

## 7. Make it fail

Add these to the mutations in [teeth.md](teeth.md), and confirm the replay names the scenario and the action for each:

1. Delete one sub-call from the orchestrator.
2. Swap two sub-calls.
3. Replace one sub-call with an inline write of the same rows.
4. Change one argument the orchestrator passes to a sub-call.
5. Move a commit across a step boundary that the model has a crash action at.

## 8. Write-up

Add to the hand-back list in the skill:

1. For each orchestrator: its actions in order, which boundary each pause point uses, and whether section 3 or section 6 covers the order.
2. Each sub-function, and the refinement that checks it on its own.
3. The sub-calls that are faked rather than recorded around the real implementation, and why.
