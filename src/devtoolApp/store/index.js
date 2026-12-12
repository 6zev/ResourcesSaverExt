import { useReducer, useMemo, useEffect, useRef, createContext, useContext } from 'react';
import { appReducers, appInitialState } from './reducers';

export const StoreContext = createContext({});

export const useStore = () => {
  return useContext(StoreContext);
};

export const useStoreConfigure = () => {
  const [state, dispatch] = useReducer(appReducers, appInitialState, () => appInitialState);

  /**
   * Thunk (`dispatch(fn)`) cần `getState()` trả về state MỚI NHẤT.
   *
   * Bản cũ truyền thẳng biến `state` vào closure rồi memo hoá theo `[dispatch]`,
   * nên `getState` mãi mãi trả về state của lần render ĐẦU TIÊN — thunk đọc phải
   * dữ liệu cũ và âm thầm làm sai. Dùng ref để luôn trỏ tới giá trị hiện tại.
   */
  const stateRef = useRef(state);
  stateRef.current = state;

  const thunkDispatch = useMemo(
    () => (action) => {
      if (typeof action === `function`) {
        return action(dispatch, () => stateRef.current); // dispatch & getAllState
      } else {
        return dispatch(action);
      }
    },
    [dispatch]
  );

  // Phơi ra console để tiện debug, nhưng chỉ gán khi state đổi (không tạo object
  // mới mỗi lần render như trước).
  useEffect(() => {
    window.debugState = state;
  }, [state]);

  return [state, thunkDispatch, { state, dispatch: thunkDispatch }];
};

export default useStore;
