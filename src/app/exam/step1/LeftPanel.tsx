// src/app/exam/step1/LeftPanel.tsx
import React, { useState, useMemo } from "react";
import { BETA_D1_TABS, TEST_DATA, TEST_GROUPS } from "./useStep1Data";

export const getAllIds = (node: any): string[] => {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node._allIds)) return node._allIds;
  const ids: string[] = [];
  const traverse = (n: any) => {
    if (!n) return;
    if (Array.isArray(n.itemIds) && n.itemIds.length > 0) {
      n.itemIds.forEach((id: string) => ids.push(id));
    } else if (n.itemId) {
      ids.push(n.itemId);
    }
    if (n.children) {
      Object.values(n.children).forEach(traverse);
    } else {
      for (const k in n) {
        if (k !== 'itemId' && k !== 'itemIds' && k !== 'categoryId' && k !== 'sortOrder' && k !== 'defaultOpen' && k !== 'hideCheckbox' && k !== 'showBranchMark' && k !== 'betaCount' && k !== '_allIds' && k !== '_repId' && typeof n[k] === 'object') traverse(n[k]);
      }
    }
  };
  traverse(node);
  node._allIds = ids;
  return ids;
};

const parseId = (id: string) => {
  const match = String(id).trim().match(/^[\[\s]*([EMH])(\d)(\d)(\d+)(.*)/);
  if (!match) return null;
  
  const school = match[1] === 'E' ? 1 : match[1] === 'M' ? 2 : 3;
  const grade = parseInt(match[2], 10);
  const semester = parseInt(match[3], 10);
  const unit = parseInt(match[4], 10);
  
  const restStr = match[5];
  const restNums = restStr ? restStr.split('-').filter(Boolean).map(x => parseInt(x, 10) || 0) : [];
  
  return [school, grade, semester, unit, ...restNums];
};

const getRepresentativeId = (n: any): string => {
  if (!n || typeof n !== 'object') return "";
  if (typeof n._repId === 'string') return n._repId;
  let resolved = "";
  if (n.itemId) resolved = n.itemId;
  else if (Array.isArray(n.itemIds) && n.itemIds.length > 0) resolved = n.itemIds[0];
  else if (n.categoryId) resolved = n.categoryId;
  else if (n.children) {
    const keys = Object.keys(n.children);
    for (let i = 0; i < keys.length; i++) {
      const id = getRepresentativeId(n.children[keys[i]]);
      if (id) { resolved = id; break; }
    }
  } else {
    for (const k in n) {
      if (k !== 'itemId' && k !== 'itemIds' && k !== 'categoryId' && k !== 'sortOrder' && k !== 'defaultOpen' && k !== 'hideCheckbox' && k !== 'showBranchMark' && k !== 'betaCount' && k !== '_allIds' && k !== '_repId' && typeof n[k] === 'object') {
        const id = getRepresentativeId(n[k]);
        if (id) { resolved = id; break; }
      }
    }
  }
  n._repId = resolved;
  return resolved;
};

const compareNodes = (aKey: string, aNode: any, bKey: string, bNode: any) => {
  if (aNode?.sortOrder !== undefined && bNode?.sortOrder !== undefined && aNode.sortOrder !== bNode.sortOrder) {
    return aNode.sortOrder - bNode.sortOrder;
  }

  const idA = getRepresentativeId(aNode) || aKey;
  const idB = getRepresentativeId(bNode) || bKey;

  const pA = parseId(idA);
  const pB = parseId(idB);

  if (pA && pB) {
    const len = Math.max(pA.length, pB.length);
    for (let i = 0; i < len; i++) {
      const valA = pA[i] !== undefined ? pA[i] : -1;
      const valB = pB[i] !== undefined ? pB[i] : -1;
      if (valA !== valB) return valA - valB;
    }
    return 0;
  }
  return String(aKey).localeCompare(String(bKey), 'ko', { numeric: true });
};

const sortNumeric = (a: string, b: string) => String(a).localeCompare(String(b), 'ko', { numeric: true });
const sortD1 = (a: string, b: string) => {
  const weight: Record<string, number> = { '초등학교': 1, '중학교': 2, '고등학교': 3 };
  return (weight[a] || 99) - (weight[b] || 99) || sortNumeric(a, b);
};

const TreeNode = React.memo(({ nodeKey, node, depth, selectedItemIds, toggleItem, toggleFolder }: any) => {
  const [isOpen, setIsOpen] = useState<boolean>(node?.defaultOpen ?? (depth <= 4));

  // 상위에서 데이터 트리를 제대로 구성해 주므로 명시적인 node.children만 체크하면 됩니다.
  if (node.children) {
    const ids = getAllIds(node);
    
    const checkedCount = ids.filter((id: string) => selectedItemIds.has(id)).length;
    const isChecked = checkedCount > 0 && checkedCount === ids.length;
    const isIndeterminate = checkedCount > 0 && checkedCount < ids.length;

    const summaryClass =
      depth === 4
        ? "flex items-center space-x-2 py-1.5 px-2.5 bg-slate-100/90 hover:bg-blue-50 rounded-lg transition-colors select-none cursor-pointer group border border-slate-200/80"
        : depth === 5
        ? "flex items-center space-x-1.5 py-1 px-2 bg-slate-50/70 hover:bg-blue-50 rounded-md transition-colors select-none cursor-pointer group"
        : "flex items-center space-x-1.5 py-1 px-1.5 hover:bg-blue-50 rounded-md transition-colors select-none cursor-pointer group";

    const labelClass =
      depth === 4
        ? "text-brand font-bold text-[13px] leading-snug"
        : depth === 5
        ? "text-slate-800 font-bold text-[12px] leading-snug"
        : depth === 6
        ? "text-slate-700 font-semibold text-[11.5px] leading-snug"
        : "text-slate-600 font-semibold text-[11px] leading-snug";

    return (
      <details open={isOpen} onToggle={(e: any) => setIsOpen(e.currentTarget.open)} className={depth === 4 ? "mb-2" : depth === 5 ? "mb-1.5 pl-2 border-l-2 border-slate-200 ml-1.5" : "mb-0.5 pl-1.5 border-l border-slate-100 ml-2.5"}>
        <summary className={summaryClass}>
          <svg className="w-3.5 h-3.5 text-slate-400 group-hover:text-blue-500 transition-transform details-arrow shrink-0" style={{ transform: isOpen ? 'rotate(90deg)' : 'none' }} fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 5l7 7-7 7"></path></svg>
          {!node.hideCheckbox && (
            <input type="checkbox" ref={el => { if (el) el.indeterminate = isIndeterminate; }} checked={isChecked} onChange={e => toggleFolder(node, e.target.checked)} onClick={e => e.stopPropagation()} className="w-3.5 h-3.5 rounded border-slate-300 accent-brand cursor-pointer shrink-0" />
          )}
          <span className={labelClass}>{nodeKey}</span>
          {typeof node.betaCount === "number" && (
            <span className="ml-auto text-[10.5px] font-extrabold text-violet-700 bg-violet-100 border border-violet-200 px-1.5 py-0.5 rounded-full shrink-0">
              {node.betaCount}
            </span>
          )}
        </summary>
        {isOpen && (
          <div className={depth === 4 ? "ml-1.5 mt-1 space-y-1 pl-1" : "ml-3 mt-0.5 space-y-0.5 border-l border-slate-100 pl-1.5"}>
            {Object.keys(node.children).sort((a, b) => compareNodes(a, node.children[a], b, node.children[b])).map(k => (
              <TreeNode key={k} nodeKey={k} node={node.children[k]} depth={depth + 1} selectedItemIds={selectedItemIds} toggleItem={toggleItem} toggleFolder={toggleFolder} />
            ))}
          </div>
        )}
      </details>
    );
  } else {
    // 가장 마지막 리프 노드 (항상 데이터 원본의 올바른 이름(nodeKey)이 출력됩니다)
    const leafIds: string[] = Array.isArray(node.itemIds) && node.itemIds.length > 0 ? node.itemIds : [node.itemId];
    const isLeafChecked = leafIds.some((id: string) => selectedItemIds.has(id));
    if (node.showBranchMark) {
      return (
        <label className={`flex items-center space-x-2 py-1.5 px-2.5 ml-2 rounded-md transition-colors cursor-pointer ${isLeafChecked ? "bg-emerald-50 border border-emerald-200" : "hover:bg-emerald-50 border border-transparent"}`}>
          <span className="text-slate-400 font-bold text-[12px] select-none shrink-0">ㄴ</span>
          <input type="checkbox" checked={isLeafChecked} onChange={e => toggleItem(leafIds, e.target.checked)} className="w-3.5 h-3.5 text-emerald-600 rounded border-slate-300 accent-emerald-600 cursor-pointer shrink-0" />
          <span className={`text-[12.5px] font-bold flex-1 break-keep leading-snug ${isLeafChecked ? "text-emerald-700" : "text-slate-700"}`}>{nodeKey}</span>
        </label>
      );
    }
    return (
      <label className="flex items-center space-x-2 py-1 px-1.5 hover:bg-emerald-50 rounded-md transition-colors cursor-pointer">
        <input type="checkbox" checked={isLeafChecked} onChange={e => toggleItem(leafIds, e.target.checked)} className="w-3.5 h-3.5 text-emerald-600 rounded border-slate-300 accent-emerald-600 cursor-pointer shrink-0" />
        <span className="text-slate-600 text-[11px] flex-1 break-keep leading-snug">{nodeKey}</span>
        {typeof node.betaCount === "number" && (
          <span className="text-[10px] font-extrabold text-violet-700 bg-violet-50 border border-violet-200 px-1.5 py-0.5 rounded-full shrink-0">
            {node.betaCount}
          </span>
        )}
      </label>
    );
  }
});

export default function LeftPanel({ step1Data }: { step1Data: any }) {
  const {
    isLoading, masterData, thinkingData, testData,
    betaMasterData, betaD2Counts, isBetaLoading, isBetaMode,
    currentMode, currentD1, setCurrentD1, selectD1, currentD2, setCurrentD2,
    currentTestGroup, updateTestGroup, 
    selectedItemIds, setSelectedItemIds, searchKeyword, setSearchKeyword, searchResults,
    switchMainTab, toggleItem, toggleFolder
  } = step1Data;

  const memoizedTree = useMemo(() => {
    if (isLoading) return <div className="flex-1 flex items-center justify-center font-bold text-slate-400">단원 트리를 불러오는 중...</div>;
    if (isBetaMode && isBetaLoading) {
      return <div className="flex-1 flex items-center justify-center font-bold text-violet-500">6배수 쌍둥이·유사 문항 트리를 불러오는 중...</div>;
    }
    
    let targetData: any = {};
    if (currentMode === "regular") {
      targetData = isBetaMode
        ? betaMasterData?.[currentD1]?.[currentD2]
        : masterData[currentD1]?.[currentD2];
    } else if (currentMode === "thinking") {
      targetData = thinkingData[currentD1];
    } else if (currentMode === "test") {
      if (['주간테스트', '중간평가', '중간테스트'].includes(currentTestGroup)) {
         targetData = masterData[currentD1]?.[currentD2];
      } else {
         const activeTestData = testData || TEST_DATA;
         targetData = activeTestData[currentTestGroup];
      }
    }

    if (!targetData || Object.keys(targetData).length === 0) {
      return (
        <div className="p-8 text-slate-400 font-bold text-center">
          {isBetaMode
            ? `현재 ${currentD1} ${currentD2 || ""}에 등록된 6배수 쌍둥이·유사 문항이 없습니다.`
            : "선택된 단원이 없습니다."}
        </div>
      );
    }

    return (
      <div className="flex-1 overflow-y-auto p-6 custom-scrollbar">
        {isBetaMode && (
          <div className="mb-3 px-3 py-2 rounded-lg bg-violet-50 border border-violet-200 text-violet-800 text-xs font-bold flex items-center justify-between gap-2">
            <span>🧪 6배수 쌍둥이·유사 생성 문항 전용 아코디언 (Step 2 미리보기 테스트용)</span>
            <span className="shrink-0 bg-white text-violet-700 border border-violet-200 px-2 py-0.5 rounded-full">
              {betaD2Counts?.[currentD1]?.[currentD2] || 0}문항
            </span>
          </div>
        )}
        {Object.keys(targetData).sort((a, b) => compareNodes(a, targetData[a], b, targetData[b])).map(k => (
          <TreeNode key={k} nodeKey={k} node={targetData[k]} depth={4} selectedItemIds={selectedItemIds} toggleItem={toggleItem} toggleFolder={toggleFolder} />
        ))}
      </div>
    );
  }, [isLoading, isBetaLoading, isBetaMode, masterData, betaMasterData, betaD2Counts, thinkingData, testData, currentMode, currentD1, currentD2, currentTestGroup, selectedItemIds]);

  return (
    <section className="w-[50%] bg-white border-r border-slate-200 flex flex-col shadow-sm z-10 min-h-0">
      <div className="p-4 border-b border-slate-200 flex justify-between items-center bg-slate-50 shrink-0">
        <h2 className="font-bold text-slate-800 text-lg flex items-center gap-2"><span className="text-xl">📂</span> 문제은행 분류표</h2>
        <div className="flex bg-slate-200 p-1 rounded-lg">
          <button onClick={() => switchMainTab('regular')} className={`px-4 py-1.5 text-sm font-bold rounded-md transition-all ${currentMode === 'regular' ? 'bg-white text-brand shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}>정규 교과</button>
          <button onClick={() => switchMainTab('thinking')} className={`px-4 py-1.5 text-sm font-bold rounded-md transition-all ${currentMode === 'thinking' ? 'bg-white text-brand shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}>사고력 교과</button>
          <button onClick={() => switchMainTab('test')} className={`px-4 py-1.5 text-sm font-bold rounded-md transition-all ${currentMode === 'test' ? 'bg-white text-brand shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}>테스트 전용</button>
        </div>
      </div>

      <div className="px-4 py-3 bg-white border-b border-slate-100 shrink-0">
        <div className="relative">
          <input 
            type="text" value={searchKeyword} onChange={e => setSearchKeyword(e.target.value)} 
            placeholder="단원명, 유형, 키워드를 입력하여 즉시 검색 (2글자 이상)..." 
            className="w-full bg-slate-50 border border-slate-300 text-sm font-bold rounded-lg pl-10 pr-10 py-2.5 focus:outline-none focus:border-brand focus:ring-1 focus:ring-brand transition-colors"
          />
          <svg className="w-5 h-5 text-slate-400 absolute left-3 top-1/2 transform -translate-y-1/2" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"></path></svg>
          {searchKeyword && (
            <button onClick={() => setSearchKeyword('')} className="absolute right-3 top-1/2 transform -translate-y-1/2 text-slate-400 hover:text-slate-600 transition-colors bg-white rounded-full p-0.5">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12"></path></svg>
            </button>
          )}
        </div>
      </div>

      {searchKeyword.trim() !== "" ? (
        <div className="flex-1 overflow-y-auto p-4 custom-scrollbar bg-slate-50/50">
          <div className="text-sm font-bold text-brand mb-3 px-1">검색 결과 {searchKeyword.trim().length >= 2 && `(${searchResults.length}건)`}</div>
          {searchKeyword.trim().length < 2 ? (
            <div className="text-center py-10 text-slate-400 font-bold">✌️ 원활한 검색을 위해 2글자 이상 입력해 주세요.</div>
          ) : searchResults.length === 0 ? (
            <div className="text-center py-10 text-slate-400 font-bold">입력하신 키워드와 일치하는 단원이나 유형이 없습니다.</div>
          ) : (
            <ul className="space-y-2">
              {searchResults.map((res: any, i: number) => {
                const ids = getAllIds(res.node);
                if (ids.length === 0) return null; 
                const checkedCount = ids.filter((id: string) => selectedItemIds.has(id)).length;
                const isChecked = checkedCount > 0 && checkedCount === ids.length;
                const isIndeterminate = checkedCount > 0 && checkedCount < ids.length;
                const depth = res.path ? res.path.split(' > ').length - 1 : 0;

                return (
                  <li key={i} style={{ marginLeft: `${depth * 24}px` }} 
                      onClick={() => toggleItem(ids, !isChecked)} 
                      className={`p-3 bg-white border rounded-lg cursor-pointer flex items-start gap-3 transition-colors ${isChecked ? 'border-emerald-400 bg-emerald-50/30' : 'border-slate-200 hover:border-blue-300 hover:bg-blue-50'}`}>
                    <input type="checkbox" readOnly checked={isChecked} ref={el => { if(el) el.indeterminate = isIndeterminate; }} className="mt-1 w-4 h-4 rounded border-slate-300 accent-emerald-600 cursor-pointer pointer-events-none shrink-0" />
                    <div className="flex-1 min-w-0">
                      <div className={`text-[14px] font-bold truncate ${isChecked ? 'text-emerald-700' : 'text-slate-700'}`}>{res.title}</div>
                      <div className="text-xs font-bold text-slate-400 mt-1 truncate">{res.path}</div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
        <>
          <div className="shrink-0 border-b border-slate-200 bg-white">
            <div className="flex px-4 pt-4 space-x-5 border-b border-slate-100 overflow-x-auto whitespace-nowrap no-scrollbar">
              {currentMode === 'regular' && Object.keys(masterData).sort(sortD1).map(d1 => (
                <button key={d1} onClick={() => selectD1(d1)} className={`pb-3 px-2 text-base font-bold border-b-4 transition-colors ${currentD1 === d1 ? 'border-brand text-brand' : 'border-transparent text-slate-400 hover:text-slate-600'}`}>{d1}</button>
              ))}
              {currentMode === 'regular' && BETA_D1_TABS.map(({ key }) => {
                const tabCount = Object.values(betaD2Counts?.[key] || {}).reduce(
                  (acc: number, n: any) => acc + (Number(n) || 0),
                  0
                );
                const isActive = currentD1 === key;
                return (
                  <button
                    key={key}
                    onClick={() => selectD1(key)}
                    className={`pb-3 px-2 text-base font-bold border-b-4 transition-colors flex items-center gap-1.5 ${
                      isActive
                        ? 'border-violet-600 text-violet-700'
                        : 'border-transparent text-slate-400 hover:text-violet-600'
                    }`}
                  >
                    <span>{key}</span>
                    {!isBetaLoading && tabCount > 0 && (
                      <span
                        className={`text-[11px] px-1.5 py-0.5 rounded-full font-extrabold leading-none ${
                          isActive ? 'bg-violet-100 text-violet-700' : 'bg-slate-100 text-slate-500'
                        }`}
                      >
                        {tabCount}
                      </span>
                    )}
                  </button>
                );
              })}
              {currentMode === 'thinking' && Object.keys(thinkingData).sort(sortD1).map(d1 => (
                <button key={d1} onClick={() => setCurrentD1(d1)} className={`pb-3 px-2 text-base font-bold border-b-4 transition-colors ${currentD1 === d1 ? 'border-brand text-brand' : 'border-transparent text-slate-400 hover:text-slate-600'}`}>{d1}</button>
              ))}
              {currentMode === 'test' && TEST_GROUPS.map(grp => (
                <button key={grp} onClick={() => updateTestGroup(grp)} className={`pb-3 px-2 text-base font-bold border-b-4 transition-colors ${currentTestGroup === grp ? 'border-rose-600 text-rose-600' : 'border-transparent text-slate-400 hover:text-slate-600'}`}>{grp}</button>
              ))}
            </div>

            {currentMode === 'regular' && (
              <div className="flex px-4 py-3 gap-2 flex-wrap">
                {Object.keys((isBetaMode ? betaMasterData?.[currentD1] : masterData[currentD1]) || {}).sort(sortNumeric).map(d2 => {
                  const betaCnt = isBetaMode ? (betaD2Counts?.[currentD1]?.[d2] || 0) : 0;
                  const isActiveD2 = currentD2 === d2;
                  return (
                    <button
                      key={d2}
                      onClick={() => setCurrentD2(d2)}
                      className={`min-w-[110px] px-3 flex justify-center items-center gap-1.5 py-2 rounded-full text-[14px] font-bold transition-colors shrink-0 ${
                        isActiveD2
                          ? isBetaMode
                            ? 'bg-violet-700 text-white shadow-md'
                            : 'bg-slate-800 text-white shadow-md'
                          : isBetaMode && betaCnt === 0
                            ? 'bg-slate-50 text-slate-400 border border-slate-200/80 hover:bg-slate-100'
                            : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      <span>{d2}</span>
                      {isBetaMode && !isBetaLoading && betaCnt > 0 && (
                        <span
                          className={`text-[10.5px] px-1.5 py-0.5 rounded-full font-extrabold leading-none ${
                            isActiveD2 ? 'bg-violet-500 text-white' : 'bg-violet-100 text-violet-700'
                          }`}
                        >
                          {betaCnt}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {currentMode === 'test' && ['주간테스트', '중간평가', '중간테스트'].includes(currentTestGroup) && (
              <div className="flex flex-col bg-slate-50 border-b border-slate-100">
                 <div className="flex px-4 py-2.5 gap-3 overflow-x-auto no-scrollbar border-b border-slate-100">
                   {Object.keys(masterData).sort(sortD1).map(d1 => (
                     <button key={d1} onClick={() => setCurrentD1(d1)} className={`px-4 py-1.5 text-[13px] font-bold rounded-full transition-colors ${currentD1 === d1 ? 'bg-rose-500 text-white shadow-md' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'}`}>{d1}</button>
                   ))}
                 </div>
                 <div className="flex px-4 py-2.5 gap-2 flex-wrap">
                   {Object.keys(masterData[currentD1] || {}).sort(sortNumeric).map(d2 => (
                     <button key={d2} onClick={() => setCurrentD2(d2)} className={`w-[100px] flex justify-center items-center py-1.5 rounded-full text-[12px] font-bold transition-colors shrink-0 ${currentD2 === d2 ? 'bg-slate-800 text-white shadow-md' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'}`}>{d2}</button>
                   ))}
                 </div>
              </div>
            )}
          </div>
          {memoizedTree}
        </>
      )}
    </section>
  );
}