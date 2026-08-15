export type Unsubscribe = () => void;
export type Selector<State, Selected> = (state: Readonly<State>) => Selected;

export interface Store<State, Action> {
  getState(): Readonly<State>;
  dispatch(action: Action): Readonly<State>;
  subscribe<Selected>(selector: Selector<State, Selected>, listener: (value: Selected, state: Readonly<State>) => void): Unsubscribe;
}

export function createStore<State, Action>(
  initialState: State,
  reducer: (state: Readonly<State>, action: Action) => State
): Store<State, Action> {
  let state = Object.freeze({ ...initialState }) as Readonly<State>;
  const subscriptions = new Set<{
    selector: Selector<State, unknown>;
    listener: (value: unknown, state: Readonly<State>) => void;
    value: unknown;
  }>();

  return {
    getState: () => state,
    dispatch(action) {
      const next = Object.freeze(reducer(state, action));
      if (Object.is(next, state)) return state;
      state = next;
      for (const subscription of subscriptions) {
        const selected = subscription.selector(state);
        if (!Object.is(selected, subscription.value)) {
          subscription.value = selected;
          subscription.listener(selected, state);
        }
      }
      return state;
    },
    subscribe(selector, listener) {
      const subscription = {
        selector: selector as Selector<State, unknown>,
        listener: listener as (value: unknown, state: Readonly<State>) => void,
        value: selector(state)
      };
      subscriptions.add(subscription);
      return () => subscriptions.delete(subscription);
    }
  };
}
