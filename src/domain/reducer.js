// Reducer de estado da escola — portado do Passarinho, começando pelas ações de
// Turmas e Alunos. Novas ações (faltas, reposições, ausências…) entram nas
// próximas fatias, reaproveitando o código original.

import { genId, arr, getTurmaLabel, turmaShortLabel, EXTENSO, formatHorario, getFaltaEarliest, getFaltaExpiry, faltaExpirada, fmtBR, fmtBRFull, todayStr, getMesNome, dateToStr, parseDate, TURMA_EXTRA_ID, faltasDoMes } from './helpers.js';
import { isFeriado, isRecesso, mesEhRecesso, getClassDatesInRange } from './calendario.js';
import { computeVagasExtras, fmtDatesText, stripVagasCanceladas, destinoReposicaoAoCancelar } from './reposicao.js';
import { computeResumoDia } from './resumo.js';

export const EMPTY_STATE = {
  turmas: [], faltas: [], reposicoes: [], vagas: [],
  ausencias: [], acessos: [], creditos: [], notas: [],
  log: [], aulasCanceladas: [], snapshots: [], resumosDiarios: {},
  estatisticas: { faltasExpiradas: [] },
};

// Tetos de retenção (como no Passarinho: nada cresce sem limite no blob).
const MAX_SNAPSHOTS = 20;
const RESUMO_JANELA_DIAS = 15; // congela dias faltantes nesta janela para trás
const RESUMO_RETENCAO_DIAS = 92; // ~3 meses

// A "turma extra" é o balde de quem não tem turma fixa: alunos avulsos e
// ex-alunos que ainda têm direito pendente. Não tem dia nem horário — por isso
// não gera datas de aula, vagas nem resumo do dia. Sempre existe.
function comTurmaExtra(turmas) {
  if (turmas.some((t) => t.id === TURMA_EXTRA_ID)) return turmas;
  return [...turmas, { id: TURMA_EXTRA_ID, encontros: [], capacidade: 99, capacidadeFisica: null, observacao: '', alunos: [] }];
}

// Migração de exibição do log: entradas antigas guardaram o dia por extenso com
// "-feira" (ex.: "Segunda-feira e Quarta-feira"). Os rótulos de turma agora saem
// sem isso, então tanto o texto exibido quanto os filtros que casam o rótulo
// dentro da descrição (histórico do aluno) precisam bater. Removemos "-feira"
// das descrições já salvas, preservando "Sexta-feira Santa" (nome de feriado).
// Roda no load e é persistido no próximo write.
const RE_FEIRA = /(Segunda|Terça|Quarta|Quinta|Sexta)-feira(?! Santa)/g;
function limparFeiraLog(log) {
  let mudou = false;
  const out = arr(log).map((e) => {
    if (e && typeof e.descricao === 'string' && e.descricao.includes('-feira')) {
      const novo = e.descricao.replace(RE_FEIRA, '$1');
      if (novo !== e.descricao) { mudou = true; return { ...e, descricao: novo }; }
    }
    return e;
  });
  return mudou ? out : arr(log);
}

// Fecha o ciclo falta→reposição quando as datas já passaram — mesma regra do
// CLEANUP/SYNC_FROM_FIREBASE do app original (Passarinho). Roda dentro do
// normalizeState, então vale no load, dentro da transação de escrita E na fatia
// do aluno (Worker) — a tela do aluno e o Painel ficam iguais sem depender de a
// ação CLEANUP ter sido disparada (o Worker não dispara). É só data (não usa
// config) e é idempotente:
//   1) reposição cuja data já passou vira 'realizada' (ela aconteceu);
//   2) a falta 'marcada' some quando sua reposição já está realizada E todas as
//      datas da falta já passaram. O `.every(... < td)` evita a vaga sumir antes
//      de a aula acontecer (nota do Passarinho: falta reposta ANTES da aula não
//      pode ser limpa cedo demais).
//   3) ...e só depois que o resumo daquele dia foi congelado (ou o dia saiu da
//      janela de congelamento). Sem isso, quem repôs antes ou no mesmo dia da
//      falta aparecia como PRESENTE no resumo: a falta sumia antes de o resumo
//      do dia ser montado (mesmo erro corrigido no Passarinho).
function fecharCiclosPassados(faltas, reposicoes, td, resumos) {
  const congelados = resumos && typeof resumos === 'object' ? resumos : {};
  const limiteJanela = (() => { const d = parseDate(td); d.setDate(d.getDate() - RESUMO_JANELA_DIAS); return dateToStr(d); })();
  const resumoFeito = (d) => !!congelados[d] || d < limiteJanela;
  const fs = arr(faltas);
  const rs = arr(reposicoes);
  const repos = rs.map((r) => (r && !r.realizada && r.dataReposicao && r.dataReposicao < td ? { ...r, realizada: true } : r));
  const realizadasIds = new Set(repos.filter((r) => r && r.realizada).map((r) => r.id));
  const ativas = fs.filter((f) =>
    !(f.status === 'marcada' && f.reposicaoId && realizadasIds.has(f.reposicaoId) && arr(f.datas).every((d) => d < td && resumoFeito(d))));
  const reposMudou = repos.some((r, i) => r !== rs[i]);
  return { faltas: ativas.length === fs.length ? fs : ativas, reposicoes: reposMudou ? repos : rs };
}

export function normalizeState(data) {
  const s = data && typeof data === 'object' ? data : {};
  const { faltas, reposicoes } = fecharCiclosPassados(s.faltas, s.reposicoes, todayStr(), s.resumosDiarios);
  return {
    ...EMPTY_STATE,
    ...s,
    turmas: comTurmaExtra(arr(s.turmas)), faltas, reposicoes,
    vagas: arr(s.vagas), ausencias: arr(s.ausencias), acessos: arr(s.acessos),
    creditos: arr(s.creditos), notas: arr(s.notas), log: limparFeiraLog(s.log), aulasCanceladas: arr(s.aulasCanceladas),
    snapshots: arr(s.snapshots),
    resumosDiarios: (s.resumosDiarios && typeof s.resumosDiarios === 'object' && !Array.isArray(s.resumosDiarios)) ? s.resumosDiarios : {},
    estatisticas: {
      faltasExpiradas: arr((s.estatisticas || {}).faltasExpiradas),
      reposCanceladas: arr((s.estatisticas || {}).reposCanceladas),
    },
  };
}

function addLog(log, autor, descricao, origem) {
  const entry = { id: genId('log'), ts: new Date().toISOString(), professor: autor || '?', descricao };
  if (origem) entry.origem = origem;
  return [entry, ...arr(log)].slice(0, 6000);
}

export function reducer(state, action, config) {
  let next = state;
  const autor = action.autor;

  switch (action.type) {
    case 'ADD_TURMA': {
      const encontros = arr(action.encontros)
        .filter((e) => e && e.diaSemana)
        .map((e) => ({ diaSemana: e.diaSemana, hora: Number(e.hora), minuto: Number(e.minuto) || 0, horario: formatHorario(e.hora, e.minuto) }));
      if (!encontros.length) return state;
      const id = genId('turma');
      const nova = { id, encontros, capacidade: action.capacidade || 7, capacidadeFisica: action.capacidadeFisica ? Number(action.capacidadeFisica) : null, observacao: action.observacao || '', alunos: [] };
      next = { ...state, turmas: [...state.turmas, nova] };
      next.log = addLog(state.log, autor, `Criou turma ${turmaShortLabel(nova)}`);
      break;
    }

    case 'DELETE_TURMA': {
      const turmaDel = state.turmas.find((t) => t.id === action.id);
      next = {
        ...state,
        turmas: state.turmas.filter((t) => t.id !== action.id),
        faltas: state.faltas.filter((f) => f.turmaId !== action.id),
        vagas: state.vagas.filter((v) => v.turmaId !== action.id),
        ausencias: state.ausencias.filter((a) => a.turmaId !== action.id),
        // Sem isto sobram notas órfãs e — pior — links de aluno ainda válidos
        // apontando para uma turma que não existe mais.
        notas: arr(state.notas).filter((n) => n.turmaId !== action.id),
        acessos: arr(state.acessos).filter((a) => a.turmaId !== action.id),
      };
      if (turmaDel) next.log = addLog(state.log, autor, `Excluiu turma ${getTurmaLabel(state.turmas, turmaDel.id)}`);
      break;
    }

    case 'UPDATE_TURMA': {
      next = {
        ...state,
        turmas: state.turmas.map((t) => t.id === action.id
          ? {
              ...t,
              capacidade: action.capacidade ?? t.capacidade,
              observacao: action.observacao ?? t.observacao,
              capacidadeFisica: action.capacidadeFisica !== undefined ? (action.capacidadeFisica || null) : t.capacidadeFisica,
            }
          : t),
      };
      break;
    }

    case 'ADD_ALUNO': {
      next = {
        ...state,
        turmas: state.turmas.map((t) => {
          if (t.id !== action.turmaId) return t;
          if (arr(t.alunos).includes(action.nome)) return t; // sem duplicar na mesma turma
          return { ...t, alunos: [...arr(t.alunos), action.nome] };
        }),
      };
      if (!state.turmas.find((t) => t.id === action.turmaId)?.alunos?.includes(action.nome)) {
        next.log = addLog(state.log, autor, `Adicionou ${action.nome} à turma ${getTurmaLabel(state.turmas, action.turmaId)}`);
      }
      break;
    }

    // Cadastro em lote (lista colada). A tela já filtrou os repetidos com
    // lerListaDeAlunos; aqui só garantimos de novo que ninguém entra duas vezes.
    case 'ADD_ALUNOS': {
      const turma = state.turmas.find((t) => t.id === action.turmaId);
      if (!turma) return state;
      const novos = [];
      for (const nome of arr(action.nomes)) {
        if (typeof nome !== 'string' || !nome.trim()) continue;
        if (arr(turma.alunos).includes(nome) || novos.includes(nome)) continue;
        novos.push(nome);
      }
      if (!novos.length) return state;
      next = {
        ...state,
        turmas: state.turmas.map((t) => (t.id === action.turmaId ? { ...t, alunos: [...arr(t.alunos), ...novos] } : t)),
        log: addLog(state.log, autor, `Adicionou à turma ${getTurmaLabel(state.turmas, action.turmaId)} (${novos.length}): ${novos.join(', ')}`),
      };
      break;
    }

    case 'CHANGE_TURMA_ALUNO': {
      const { oldTurmaId, newTurmaId, nome } = action;
      if (!oldTurmaId || !newTurmaId || oldTurmaId === newTurmaId) return state;
      const destino = state.turmas.find((t) => t.id === newTurmaId);
      if (destino && arr(destino.alunos).includes(nome)) return state; // já existe nome igual na turma destino
      next = {
        ...state,
        turmas: state.turmas.map((t) => {
          if (t.id === oldTurmaId) return { ...t, alunos: arr(t.alunos).filter((a) => a !== nome) };
          if (t.id === newTurmaId) return arr(t.alunos).includes(nome) ? t : { ...t, alunos: [...arr(t.alunos), nome] };
          return t;
        }),
        faltas: state.faltas.map((f) => (f.turmaId === oldTurmaId && f.alunoNome === nome ? { ...f, turmaId: newTurmaId } : f)),
        reposicoes: state.reposicoes.map((r) => (r.turmaOrigemId === oldTurmaId && r.alunoNome === nome ? { ...r, turmaOrigemId: newTurmaId } : r)),
        ausencias: state.ausencias.map((a) => (a.turmaId === oldTurmaId && a.alunoNome === nome ? { ...a, turmaId: newTurmaId } : a)),
        acessos: arr(state.acessos).map((a) => (a.turmaId === oldTurmaId && a.alunoNome === nome ? { ...a, turmaId: newTurmaId } : a)),
      };
      next.log = addLog(state.log, autor, `Moveu ${nome} de ${getTurmaLabel(state.turmas, oldTurmaId)} → ${getTurmaLabel(state.turmas, newTurmaId)}`);
      break;
    }

    case 'REMOVE_ALUNO': {
      next = {
        ...state,
        turmas: state.turmas.map((t) => t.id === action.turmaId
          ? { ...t, alunos: arr(t.alunos).filter((a) => a !== action.nome) }
          : t),
        // Tirou o aluno da turma → o link dele para essa turma deixa de valer.
        acessos: arr(state.acessos).filter((a) => !(a.turmaId === action.turmaId && a.alunoNome === action.nome)),
      };
      break;
    }

    case 'RENAME_ALUNO': {
      const { turmaId, oldNome, newNome } = action;
      if (!newNome || newNome === oldNome) return state;
      // Nome que já existe na turma: recusado (seriam duas pessoas iguais).
      const turmaRen = state.turmas.find((t) => t.id === turmaId);
      if (turmaRen && arr(turmaRen.alunos).some((a) => a !== oldNome && a.toLowerCase() === newNome.toLowerCase())) return state;
      next = {
        ...state,
        turmas: state.turmas.map((t) => t.id === turmaId
          ? { ...t, alunos: arr(t.alunos).map((a) => (a === oldNome ? newNome : a)) }
          : t),
        faltas: state.faltas.map((f) => (f.turmaId === turmaId && f.alunoNome === oldNome ? { ...f, alunoNome: newNome } : f)),
        reposicoes: state.reposicoes.map((r) => (r.turmaOrigemId === turmaId && r.alunoNome === oldNome ? { ...r, alunoNome: newNome } : r)),
        ausencias: state.ausencias.map((a) => (a.turmaId === turmaId && a.alunoNome === oldNome ? { ...a, alunoNome: newNome } : a)),
        acessos: arr(state.acessos).map((a) => (a.turmaId === turmaId && a.alunoNome === oldNome ? { ...a, alunoNome: newNome } : a)),
        // Os créditos extras acompanham o nome novo (antes ficavam no antigo).
        creditos: arr(state.creditos).map((c) => (c.turmaId === turmaId && c.alunoNome === oldNome ? { ...c, alunoNome: newNome } : c)),
      };
      next.log = addLog(state.log, autor, `Renomeou ${oldNome} → ${newNome} (${getTurmaLabel(state.turmas, turmaId)})`);
      break;
    }

    case 'ADD_FALTA': {
      const { alunoNome, turmaId } = action;
      const datasRaw = action.datasComTipo || arr(action.datas).map((d) => ({ data: d, semAntecedencia: false }));
      // Feriado/recesso nunca viram falta (datas bloqueadas).
      const datas = datasRaw.filter(({ data }) => !isFeriado(data, config) && !isRecesso(data, config));
      const novasFaltas = [];
      const novasVagas = [];
      let reposicoes = state.reposicoes;
      datas.forEach(({ data, semAntecedencia }) => {
        const existe = state.faltas.some((f) => f.alunoNome === alunoNome && f.turmaId === turmaId && arr(f.datas).includes(data) && (f.status === 'pendente' || f.status === 'marcada'));
        if (existe) return;
        const faltaId = genId('f');
        novasFaltas.push({ id: faltaId, alunoNome, turmaId, datas: [data], status: 'pendente', semAntecedencia: !!semAntecedencia, criadoPor: autor || null, criadoEm: new Date().toISOString() });
        // Se já havia reposição marcada nessa turma/data sem vaga própria, ela regulariza para esta falta.
        const repoOrfao = reposicoes.find((r) => r.turmaReposicaoId === turmaId && r.dataReposicao === data && !r.realizada && !r.vagaConsumedFaltaId);
        if (repoOrfao) {
          reposicoes = reposicoes.map((r) => (r.id === repoOrfao.id ? { ...r, vagaConsumedFaltaId: faltaId, vagaExtra: false, semVagaOficial: false } : r));
        } else {
          novasVagas.push({ id: genId('v'), turmaId, data, faltaId });
        }
      });
      next = { ...state, faltas: [...state.faltas, ...novasFaltas], vagas: [...state.vagas, ...novasVagas], reposicoes };
      if (novasFaltas.length) {
        const semAnt = novasFaltas.some((f) => f.semAntecedencia);
        const datasLbl = fmtDatesText(novasFaltas.map((f) => f.datas[0]));
        next.log = addLog(state.log, autor, `Registrou falta${semAnt ? ' sem antecedência' : ''} de ${alunoNome} (${getTurmaLabel(state.turmas, turmaId)}) — ${datasLbl}`, action.origem);
      }
      break;
    }

    case 'ADD_REPOSICAO': {
      const { alunoNome, dataReposicao, turmaReposicaoId, tipo } = action;
      // Na própria turma não há reposição: é a mesma aula. A exceção é a vaga
      // que a falta do próprio aluno liberou — repor nela desfaz o ciclo, e o
      // resultado é exatamente o de cancelar a falta (decisão do Pedro: os dois
      // caminhos levam ao mesmo lugar).
      if (turmaReposicaoId && action.turmaOrigemId && turmaReposicaoId === action.turmaOrigemId) {
        const propria = arr(state.faltas).find((f) => f.alunoNome === alunoNome && f.turmaId === turmaReposicaoId
          && f.status === 'pendente' && !f.cancelamentoId && arr(f.datas).includes(dataReposicao));
        if (propria) return reducer(state, { type: 'CANCEL_FALTA', id: propria.id, origem: action.origem, autor }, config);
        return state;
      }
      const repoId = genId('r');
      const semVagaOficial = action.semVagaOficial || false;
      const vagaRaw = action.vagaSelId ? state.vagas.find((v) => v.id === action.vagaSelId) : null;
      // Se a vaga escolhida é extra mas há vaga de falta/férias no mesmo slot, consome a de falta (mantém a extra livre).
      const vagaConsumed = vagaRaw?.vagaExtra
        ? (state.vagas.find((v) => v.turmaId === turmaReposicaoId && v.data === dataReposicao && (v.faltaId || v.ausenciaId) && !v.vagaExtra) || vagaRaw)
        : vagaRaw;
      const vagaConsumedFaltaId = vagaConsumed?.faltaId || null;
      const vagaConsumedAusenciaId = vagaConsumed?.ausenciaId || null;
      const isVagaExtra = !!vagaConsumed?.vagaExtra;
      const removeVaga = (vs) => (vagaConsumed ? vs.filter((v) => v.id !== vagaConsumed.id) : vs);
      const tRLbl = getTurmaLabel(state.turmas, turmaReposicaoId);

      if (action.ausenciaId) {
        next = {
          ...state,
          ausencias: state.ausencias.map((a) => (a.id === action.ausenciaId ? { ...a, creditoUsado: true } : a)),
          reposicoes: [...state.reposicoes, { id: repoId, alunoNome, turmaOrigemId: action.turmaOrigemId, faltaId: null, ausenciaId: action.ausenciaId, vagaConsumedAusenciaId, dataReposicao, turmaReposicaoId, tipo: 'reposicao_ferias', realizada: false, semVagaOficial, vagaConsumedFaltaId, vagaExtra: isVagaExtra, criadoPor: autor || null, criadoEm: new Date().toISOString() }],
          vagas: removeVaga(state.vagas),
        };
        next.log = addLog(state.log, autor, `Agendou reposição (férias) de ${alunoNome} (${getTurmaLabel(state.turmas, action.turmaOrigemId)}) → ${tRLbl}, ${fmtBRFull(dataReposicao)}`, action.origem);
      } else if (action.creditoId) {
        next = {
          ...state,
          creditos: arr(state.creditos).map((c) => (c.id === action.creditoId ? { ...c, usado: true } : c)),
          reposicoes: [...state.reposicoes, { id: repoId, alunoNome, turmaOrigemId: action.turmaOrigemId, faltaId: null, creditoId: action.creditoId, vagaConsumedFaltaId, vagaExtra: isVagaExtra, dataReposicao, turmaReposicaoId, tipo: 'reposicao_credito', realizada: false, semVagaOficial, criadoPor: autor || null, criadoEm: new Date().toISOString() }],
          vagas: removeVaga(state.vagas),
        };
        next.log = addLog(state.log, autor, `Agendou reposição (crédito extra) de ${alunoNome} (${getTurmaLabel(state.turmas, action.turmaOrigemId)}) → ${tRLbl}, ${fmtBRFull(dataReposicao)}`, action.origem);
      } else if (tipo === 'aula_extra') {
        const turmaOrigemId = action.turmaOrigemId || (state.turmas.find((t) => arr(t.alunos).includes(alunoNome)) || {}).id || null;
        next = {
          ...state,
          reposicoes: [...state.reposicoes, { id: repoId, alunoNome, turmaOrigemId, faltaId: null, dataReposicao, turmaReposicaoId, tipo: 'aula_extra', realizada: false, semVagaOficial, pago: false, vagaConsumedFaltaId, vagaExtra: isVagaExtra, criadoPor: autor || null, criadoEm: new Date().toISOString() }],
          vagas: removeVaga(state.vagas),
        };
        next.log = addLog(state.log, autor, `Agendou aula extra de ${alunoNome} (${getTurmaLabel(state.turmas, turmaOrigemId)}) → ${tRLbl}, ${fmtBRFull(dataReposicao)}`, action.origem);
      } else {
        const pending = action.faltaId
          ? state.faltas.filter((f) => f.id === action.faltaId && f.status === 'pendente')
          : state.faltas.filter((f) => f.alunoNome === alunoNome && f.turmaId === action.turmaOrigemId && f.status === 'pendente' && !f.semAntecedencia).sort((a, b) => getFaltaEarliest(a).localeCompare(getFaltaEarliest(b)));
        if (pending.length) {
          const oldest = pending[0];
          next = {
            ...state,
            faltas: state.faltas.map((f) => (f.id === oldest.id ? { ...f, status: 'marcada', reposicaoId: repoId } : f)),
            reposicoes: [...state.reposicoes, { id: repoId, alunoNome, turmaOrigemId: oldest.turmaId, faltaId: oldest.id, dataReposicao, turmaReposicaoId, tipo: 'reposicao', realizada: false, semVagaOficial, vagaConsumedFaltaId, vagaExtra: isVagaExtra, criadoPor: autor || null, criadoEm: new Date().toISOString() }],
            vagas: removeVaga(state.vagas),
          };
          next.log = addLog(state.log, autor, `Agendou reposição de ${alunoNome} (${getTurmaLabel(state.turmas, oldest.turmaId)}) → ${tRLbl}, ${fmtBRFull(dataReposicao)}`, action.origem);
        } else {
          const turmaOrigemId = action.turmaOrigemId || (state.turmas.find((t) => arr(t.alunos).includes(alunoNome)) || {}).id || null;
          next = {
            ...state,
            reposicoes: [...state.reposicoes, { id: repoId, alunoNome, turmaOrigemId, faltaId: null, dataReposicao, turmaReposicaoId, tipo: 'reposicao', realizada: false, semVagaOficial, vagaConsumedFaltaId, vagaExtra: isVagaExtra, semFaltaVinculada: true, observacao: 'Reposição sem falta vinculada — verificar', criadoPor: autor || null, criadoEm: new Date().toISOString() }],
            vagas: removeVaga(state.vagas),
          };
          next.log = addLog(state.log, autor, `Agendou reposição de ${alunoNome} (${getTurmaLabel(state.turmas, turmaOrigemId)}) → ${tRLbl}, ${fmtBRFull(dataReposicao)}`, action.origem);
        }
      }
      // Recalcula vagas extras após o agendamento.
      next = { ...next, vagas: computeVagasExtras(next.turmas, next.faltas, next.reposicoes, next.vagas, todayStr(), next.ausencias, config) };
      break;
    }

    case 'CANCEL_FALTA': {
      const falta = state.faltas.find((f) => f.id === action.id);
      if (!falta) return state;
      const tdCf = todayStr();
      let newVagas = state.vagas.filter((v) => v.faltaId !== falta.id);
      let newRepos = state.reposicoes;
      let faltasBase = state.faltas;
      let ausBase = state.ausencias;
      let credBase = arr(state.creditos);
      let sufixo = '';
      // Reposição da própria falta: nenhuma reposição pode apontar para uma
      // falta que deixou de existir.
      const destino = destinoReposicaoAoCancelar(state, falta, config, tdCf);
      if (destino.tipo !== 'nenhuma') {
        const repo = destino.repo;
        const semFalta = { faltaId: null, semFaltaVinculada: true, observacao: 'Reposição sem falta vinculada — verificar' };
        if (destino.tipo === 'realizada') {
          newRepos = newRepos.map((r) => (r.id === repo.id ? { ...r, ...semFalta } : r));
          sufixo = ' — reposição já feita mantida, sem falta vinculada';
        } else if (destino.tipo === 'credito') {
          const d = destino.direito;
          const limpa = { faltaId: null, ausenciaId: null, creditoId: null, semFaltaVinculada: false, observacao: null };
          if (d.kind === 'falta') {
            faltasBase = faltasBase.map((f) => (f.id === d.id ? { ...f, status: 'marcada', reposicaoId: repo.id } : f));
            newRepos = newRepos.map((r) => (r.id === repo.id ? { ...r, ...limpa, faltaId: d.id, tipo: 'reposicao' } : r));
            const outra = state.faltas.find((f) => f.id === d.id);
            sufixo = ` — reposição de ${fmtBRFull(repo.dataReposicao)} passou para a falta de ${fmtBRFull(arr(outra?.datas)[0] || '')}`;
          } else if (d.kind === 'ferias') {
            ausBase = ausBase.map((a) => (a.id === d.id ? { ...a, creditoUsado: true } : a));
            newRepos = newRepos.map((r) => (r.id === repo.id ? { ...r, ...limpa, ausenciaId: d.id, tipo: 'reposicao_ferias' } : r));
            sufixo = ` — reposição de ${fmtBRFull(repo.dataReposicao)} passou para o crédito de férias`;
          } else {
            credBase = credBase.map((c) => (c.id === d.id ? { ...c, usado: true } : c));
            newRepos = newRepos.map((r) => (r.id === repo.id ? { ...r, ...limpa, creditoId: d.id, tipo: 'reposicao_credito' } : r));
            sufixo = ` — reposição de ${fmtBRFull(repo.dataReposicao)} passou para o crédito extra`;
          }
        } else {
          // Sem outro crédito: quem cancela escolhe. Sem escolha, nada muda.
          if (action.repoSemCredito === 'manter') {
            newRepos = newRepos.map((r) => (r.id === repo.id ? { ...r, ...semFalta } : r));
            sufixo = ` — reposição de ${fmtBRFull(repo.dataReposicao)} mantida, sem falta vinculada`;
          } else if (action.repoSemCredito === 'cancelar') {
            newRepos = newRepos.filter((r) => r.id !== repo.id);
            if (repo.vagaConsumedFaltaId) newVagas = [...newVagas, { id: genId('v'), turmaId: repo.turmaReposicaoId, data: repo.dataReposicao, faltaId: repo.vagaConsumedFaltaId }];
            if (repo.vagaConsumedAusenciaId) newVagas = [...newVagas, { id: genId('vf'), turmaId: repo.turmaReposicaoId, data: repo.dataReposicao, tipo: 'ferias', ausenciaId: repo.vagaConsumedAusenciaId }];
            sufixo = ` — reposição de ${fmtBRFull(repo.dataReposicao)} cancelada (vaga liberada)`;
          } else {
            return state;
          }
        }
      }
      const repoVinc = state.reposicoes.find((r) => r.vagaConsumedFaltaId === falta.id);
      if (repoVinc) {
        const outraVaga = newVagas.find((v) => v.turmaId === repoVinc.turmaReposicaoId && v.data === repoVinc.dataReposicao);
        if (outraVaga) {
          newRepos = newRepos.map((r) => (r.id === repoVinc.id ? { ...r, vagaConsumedFaltaId: outraVaga.faltaId || null, vagaConsumedAusenciaId: outraVaga.ausenciaId || null, vagaExtra: !!outraVaga.vagaExtra } : r));
          newVagas = newVagas.filter((v) => v.id !== outraVaga.id);
        } else {
          newRepos = newRepos.map((r) => (r.id === repoVinc.id ? { ...r, vagaConsumedFaltaId: null } : r));
        }
      }
      const newFaltas = faltasBase.filter((f) => f.id !== falta.id);
      const vagasFinal = computeVagasExtras(state.turmas, newFaltas, newRepos, newVagas, tdCf, ausBase, config);
      next = { ...state, faltas: newFaltas, vagas: vagasFinal, reposicoes: newRepos, ausencias: ausBase, creditos: credBase };
      // Dia já congelado no Resumo do Dia: o aluno volta para "Presentes".
      const resumos = state.resumosDiarios && typeof state.resumosDiarios === 'object' ? state.resumosDiarios : {};
      let resumosNovos = null;
      arr(falta.datas).filter((d) => d < tdCf && resumos[d]).forEach((d) => {
        const r = resumos[d];
        let mexeu = false;
        const turmas = arr(r.turmas).map((t) => {
          if (t.turmaId !== falta.turmaId || !arr(t.faltaram).includes(falta.alunoNome)) return t;
          mexeu = true;
          return { ...t, faltaram: arr(t.faltaram).filter((n) => n !== falta.alunoNome), presentes: [...arr(t.presentes), falta.alunoNome], esperados: (Number(t.esperados) || 0) + 1, ajustadoEm: new Date().toISOString() };
        });
        if (mexeu) { resumosNovos = resumosNovos || { ...resumos }; resumosNovos[d] = { ...r, turmas }; }
      });
      if (resumosNovos) next.resumosDiarios = resumosNovos;
      next.log = addLog(state.log, autor, `Cancelou falta de ${falta.alunoNome} (${getTurmaLabel(state.turmas, falta.turmaId)}) — ${fmtBRFull(falta.datas[0])}${sufixo}`, action.origem);
      break;
    }

    case 'CONVERTER_TIPO_FALTA': {
      // Regular ⇄ sem antecedência. A regra de reposição muda na hora.
      const falta = state.faltas.find((f) => f.id === action.id);
      if (!falta) return state;
      const semAnt = !falta.semAntecedencia;
      next = { ...state, faltas: state.faltas.map((f) => (f.id === falta.id ? { ...f, semAntecedencia: semAnt } : f)) };
      next.log = addLog(state.log, autor, `Converteu falta de ${falta.alunoNome} (${getTurmaLabel(state.turmas, falta.turmaId)}) — ${fmtBRFull(arr(falta.datas)[0] || '')}: ${semAnt ? 'regular → sem antecedência' : 'sem antecedência → regular'}`, action.origem);
      break;
    }

    case 'CANCEL_REPOSICAO': {
      const repo = state.reposicoes.find((r) => r.id === action.id);
      if (!repo) return state;
      const registraCancel = (nx) => ({ ...nx, estatisticas: { ...(nx.estatisticas || {}), reposCanceladas: [...arr((nx.estatisticas || {}).reposCanceladas), { alunoNome: repo.alunoNome, turmaId: repo.turmaOrigemId, turmaReposicaoId: repo.turmaReposicaoId, dataReposicao: repo.dataReposicao, semCredito: false, ts: new Date().toISOString() }] } });

      if (repo.tipo === 'reposicao_ferias') {
        const restRepos = state.reposicoes.filter((r) => r.id !== repo.id);
        let newVagas = state.vagas;
        let newAus = state.ausencias;
        if (repo.ausenciaId) newAus = newAus.map((a) => (a.id === repo.ausenciaId ? { ...a, creditoUsado: false } : a));
        if (repo.vagaConsumedAusenciaId) {
          if (!newVagas.some((v) => v.ausenciaId === repo.vagaConsumedAusenciaId && v.turmaId === repo.turmaReposicaoId && v.data === repo.dataReposicao)) newVagas = [...newVagas, { id: genId('vf'), turmaId: repo.turmaReposicaoId, data: repo.dataReposicao, tipo: 'ferias', ausenciaId: repo.vagaConsumedAusenciaId }];
        } else if (repo.vagaConsumedFaltaId) {
          if (!newVagas.some((v) => v.turmaId === repo.turmaReposicaoId && v.data === repo.dataReposicao && v.faltaId === repo.vagaConsumedFaltaId)) newVagas = [...newVagas, { id: genId('v'), turmaId: repo.turmaReposicaoId, data: repo.dataReposicao, faltaId: repo.vagaConsumedFaltaId }];
        }
        next = registraCancel({ ...state, vagas: newVagas, reposicoes: restRepos, ausencias: newAus });
        next.log = addLog(state.log, autor, `Cancelou reposição (férias) de ${repo.alunoNome} (${getTurmaLabel(state.turmas, repo.turmaOrigemId)}) → ${getTurmaLabel(state.turmas, repo.turmaReposicaoId)} ${fmtBRFull(repo.dataReposicao)}`, action.origem);
        break;
      }

      if (repo.tipo === 'reposicao_credito') {
        const restRepos = state.reposicoes.filter((r) => r.id !== repo.id);
        let newVagas = state.vagas;
        let newCred = state.creditos;
        if (repo.creditoId) newCred = arr(newCred).map((c) => (c.id === repo.creditoId ? { ...c, usado: false } : c));
        if (repo.vagaConsumedFaltaId && !newVagas.some((v) => v.turmaId === repo.turmaReposicaoId && v.data === repo.dataReposicao && v.faltaId === repo.vagaConsumedFaltaId)) newVagas = [...newVagas, { id: genId('v'), turmaId: repo.turmaReposicaoId, data: repo.dataReposicao, faltaId: repo.vagaConsumedFaltaId }];
        next = registraCancel({ ...state, vagas: newVagas, reposicoes: restRepos, creditos: newCred });
        next.log = addLog(state.log, autor, `Cancelou reposição (crédito extra) de ${repo.alunoNome} (${getTurmaLabel(state.turmas, repo.turmaOrigemId)}) → ${getTurmaLabel(state.turmas, repo.turmaReposicaoId)} ${fmtBRFull(repo.dataReposicao)}`, action.origem);
        break;
      }

      const restRepos = state.reposicoes.filter((r) => r.id !== repo.id);
      const activeRepos = restRepos.filter((r) => r.alunoNome === repo.alunoNome && r.turmaOrigemId === repo.turmaOrigemId && !r.realizada && r.faltaId).sort((a, b) => getFaltaEarliest(a).localeCompare(getFaltaEarliest(b)));
      const marcadas = state.faltas.filter((f) => f.alunoNome === repo.alunoNome && f.turmaId === repo.turmaOrigemId && f.status === 'marcada').sort((a, b) => getFaltaEarliest(a).localeCompare(getFaltaEarliest(b)));
      let newFaltas = state.faltas;
      let newVagas = state.vagas;
      let newReposicoes = restRepos;
      marcadas.forEach((falta, i) => {
        if (i < activeRepos.length) {
          newFaltas = newFaltas.map((f) => (f.id === falta.id ? { ...f, reposicaoId: activeRepos[i].id } : f));
          newReposicoes = newReposicoes.map((r) => (r.id === activeRepos[i].id ? { ...r, faltaId: falta.id } : r));
        } else {
          newFaltas = newFaltas.map((f) => (f.id === falta.id ? { ...f, status: 'pendente', reposicaoId: undefined, ...(action.converterSemAntecedencia ? { semAntecedencia: true } : {}) } : f));
          const extra = arr(falta.datas).filter((d) => !newVagas.some((v) => v.turmaId === falta.turmaId && v.data === d && v.faltaId === falta.id)).map((d) => ({ id: genId('v'), turmaId: falta.turmaId, data: d, faltaId: falta.id }));
          newVagas = [...newVagas, ...extra];
        }
      });
      if (repo.vagaConsumedFaltaId && !newVagas.some((v) => v.turmaId === repo.turmaReposicaoId && v.data === repo.dataReposicao && v.faltaId === repo.vagaConsumedFaltaId)) newVagas = [...newVagas, { id: genId('v'), turmaId: repo.turmaReposicaoId, data: repo.dataReposicao, faltaId: repo.vagaConsumedFaltaId }];
      if (repo.vagaConsumedAusenciaId && !newVagas.some((v) => v.ausenciaId === repo.vagaConsumedAusenciaId && v.turmaId === repo.turmaReposicaoId && v.data === repo.dataReposicao)) newVagas = [...newVagas, { id: genId('vf'), turmaId: repo.turmaReposicaoId, data: repo.dataReposicao, tipo: 'ferias', ausenciaId: repo.vagaConsumedAusenciaId }];
      next = registraCancel({ ...state, faltas: newFaltas, vagas: newVagas, reposicoes: newReposicoes });
      next.log = addLog(state.log, autor, `Cancelou reposição de ${repo.alunoNome} (${getTurmaLabel(state.turmas, repo.turmaOrigemId)}) → ${getTurmaLabel(state.turmas, repo.turmaReposicaoId)} ${fmtBRFull(repo.dataReposicao)}${action.converterSemAntecedencia ? ' (crédito convertido p/ sem antecedência)' : ''}`, action.origem);
      break;
    }

    case 'CANCEL_REPOSICAO_SEM_CREDITO': {
      const repo = state.reposicoes.find((r) => r.id === action.id);
      if (!repo) return state;
      const restRepos = state.reposicoes.filter((r) => r.id !== repo.id);
      let newVagas = state.vagas;
      if (repo.vagaConsumedFaltaId && !newVagas.some((v) => v.turmaId === repo.turmaReposicaoId && v.data === repo.dataReposicao && v.faltaId === repo.vagaConsumedFaltaId)) newVagas = [...newVagas, { id: genId('v'), turmaId: repo.turmaReposicaoId, data: repo.dataReposicao, faltaId: repo.vagaConsumedFaltaId }];
      if (repo.vagaConsumedAusenciaId && !newVagas.some((v) => v.ausenciaId === repo.vagaConsumedAusenciaId && v.turmaId === repo.turmaReposicaoId && v.data === repo.dataReposicao)) newVagas = [...newVagas, { id: genId('vf'), turmaId: repo.turmaReposicaoId, data: repo.dataReposicao, tipo: 'ferias', ausenciaId: repo.vagaConsumedAusenciaId }];
      const faltaVinc = repo.faltaId ? state.faltas.find((f) => f.id === repo.faltaId) : state.faltas.find((f) => f.reposicaoId === repo.id && f.status === 'marcada');
      let newFaltas = state.faltas;
      let newExp = arr((state.estatisticas || {}).faltasExpiradas);
      if (faltaVinc) {
        newFaltas = state.faltas.filter((f) => f.id !== faltaVinc.id);
        newVagas = newVagas.filter((v) => v.faltaId !== faltaVinc.id);
        newExp = [...newExp, { alunoNome: faltaVinc.alunoNome, turmaId: faltaVinc.turmaId, data: faltaVinc.datas[0], expiradaEm: todayStr() }];
      }
      next = { ...state, reposicoes: restRepos, vagas: newVagas, faltas: newFaltas };
      next.log = addLog(state.log, autor, `Cancelou reposição sem crédito — ${repo.alunoNome} (${getTurmaLabel(state.turmas, repo.turmaOrigemId)}) → ${getTurmaLabel(state.turmas, repo.turmaReposicaoId)} ${fmtBRFull(repo.dataReposicao)}`, action.origem);
      next.estatisticas = { ...(next.estatisticas || {}), faltasExpiradas: newExp, reposCanceladas: [...arr((next.estatisticas || {}).reposCanceladas), { alunoNome: repo.alunoNome, turmaId: repo.turmaOrigemId, turmaReposicaoId: repo.turmaReposicaoId, dataReposicao: repo.dataReposicao, semCredito: true, ts: new Date().toISOString() }] };
      break;
    }

    case 'ADD_AUSENCIA': {
      const { alunoNome, turmaId, tipo, mesAno } = action;
      // Duplicata: mesmo aluno/turma/mês.
      if (state.ausencias.some((a) => a.alunoNome === alunoNome && a.turmaId === turmaId && a.mesAno === mesAno)) return state;
      // Trava: não marcar férias num mês em que o aluno já tem falta ativa —
      // senão a mesma pessoa abriria duas vagas no mesmo dia (uma da falta,
      // outra das férias). É preciso cancelar a(s) falta(s) primeiro. Vale como
      // rede de segurança; a mensagem clara vem da tela (professor e aluno).
      if (faltasDoMes(state.faltas, alunoNome, turmaId, mesAno).length) return state;
      // Limite por ano — POR ALUNO (decisão do AVIZ), config.regras.feriasLimiteAno (0 = ilimitado).
      const ano = mesAno.slice(0, 4);
      const limite = Number(config?.regras?.feriasLimiteAno) || 0;
      if (!action.professorOverride && limite > 0) {
        const noAno = state.ausencias.filter((a) => a.alunoNome === alunoNome && a.mesAno.slice(0, 4) === ano).length;
        if (noAno >= limite) return state;
      }
      // Crédito: só se a escola oferece crédito de férias e o mês não é de recesso.
      const daCredito = !!(config?.regras?.ferias && config?.regras?.feriasCredito) && !mesEhRecesso(mesAno, config);
      const qtd = daCredito ? (Number(config?.regras?.feriasCreditos) || 1) : 0;
      const ausId = genId('aus');
      const nova = { id: ausId, alunoNome, turmaId, tipo: tipo || 'ferias', mesAno, creditoReposicao: qtd, creditoUsado: !daCredito };
      const newAus = [...state.ausencias, nova];
      // Uma vaga de férias por data de aula do mês (menos feriado/recesso).
      const turma = state.turmas.find((t) => t.id === turmaId);
      const vagasFerias = [];
      if (turma) {
        const [y, m] = mesAno.split('-').map(Number);
        const first = `${mesAno}-01`;
        const last = dateToStr(new Date(y, m, 0));
        getClassDatesInRange(turma, first, last).forEach((date) => {
          if (isFeriado(date, config) || isRecesso(date, config)) return;
          vagasFerias.push({ id: genId('vf'), turmaId, data: date, tipo: 'ferias', ausenciaId: ausId });
        });
      }
      const vagas = computeVagasExtras(state.turmas, state.faltas, state.reposicoes, [...state.vagas, ...vagasFerias], todayStr(), newAus, config);
      next = { ...state, ausencias: newAus, vagas };
      next.log = addLog(state.log, autor, `Registrou férias de ${alunoNome} (${getTurmaLabel(state.turmas, turmaId)}) — ${getMesNome(mesAno).toLowerCase()}`, action.origem);
      break;
    }

    case 'USE_AUSENCIA_CREDITO': {
      next = { ...state, ausencias: state.ausencias.map((a) => (a.id === action.id ? { ...a, creditoUsado: true } : a)) };
      break;
    }

    case 'DELETE_AUSENCIA': {
      const ausDel = state.ausencias.find((a) => a.id === action.id);
      const newAus = state.ausencias.filter((a) => a.id !== action.id);
      const vagasSemAus = state.vagas.filter((v) => v.ausenciaId !== action.id);
      const vagas = computeVagasExtras(state.turmas, state.faltas, state.reposicoes, vagasSemAus, todayStr(), newAus, config);
      next = { ...state, ausencias: newAus, vagas };
      if (ausDel) next.log = addLog(state.log, autor, `Removeu férias de ${ausDel.alunoNome} (${getTurmaLabel(state.turmas, ausDel.turmaId)}) — ${getMesNome(ausDel.mesAno).toLowerCase()}`, action.origem);
      break;
    }

    case 'ADD_CREDITO': {
      const cred = { id: genId('cred'), alunoNome: action.alunoNome, turmaId: action.turmaId, dataExpiracao: action.dataExpiracao, usado: false, criadoPor: autor || null, criadoEm: new Date().toISOString() };
      next = { ...state, creditos: [...arr(state.creditos), cred] };
      next.log = addLog(state.log, autor, `Deu crédito extra de reposição para ${action.alunoNome} (${getTurmaLabel(state.turmas, action.turmaId)}) — expira ${fmtBRFull(action.dataExpiracao)}`, action.origem);
      break;
    }

    case 'DELETE_CREDITO': {
      const credDel = arr(state.creditos).find((c) => c.id === action.id);
      next = { ...state, creditos: arr(state.creditos).filter((c) => c.id !== action.id) };
      if (credDel) next.log = addLog(state.log, autor, `Removeu crédito extra de ${credDel.alunoNome} (${getTurmaLabel(state.turmas, credDel.turmaId)})`, action.origem);
      break;
    }

    case 'CANCEL_AULA': {
      const caT = state.turmas.find((t) => t.id === action.turmaId);
      const caData = action.data;
      if (!caT || !caData) return state;
      const cancelamentoId = genId('cancaula');
      const caMes = caData.slice(0, 7);
      const caFerias = new Set(arr(state.ausencias).filter((a) => a.turmaId === action.turmaId && a.mesAno === caMes).map((a) => a.alunoNome));
      const caJaFaltam = new Set(state.faltas.filter((f) => f.turmaId === action.turmaId && arr(f.datas).includes(caData) && (f.status === 'pendente' || f.status === 'marcada')).map((f) => f.alunoNome));
      const novasFaltas = [];
      arr(caT.alunos).forEach((nome) => {
        if (caFerias.has(nome) || caJaFaltam.has(nome)) return;
        novasFaltas.push({ id: genId('f'), alunoNome: nome, turmaId: action.turmaId, datas: [caData], status: 'pendente', semAntecedencia: false, cancelamentoId, criadoPor: autor || null, criadoEm: new Date().toISOString() });
      });
      const reposAfetadas = state.reposicoes.filter((r) => r.turmaReposicaoId === action.turmaId && r.dataReposicao === caData && !r.realizada);
      let caFaltas = [...state.faltas, ...novasFaltas];
      let caRepos = state.reposicoes;
      let caAus = state.ausencias;
      let caCred = state.creditos;
      reposAfetadas.forEach((repo) => {
        caRepos = caRepos.filter((r) => r.id !== repo.id);
        if (repo.tipo === 'reposicao_ferias' && repo.ausenciaId) caAus = caAus.map((a) => (a.id === repo.ausenciaId ? { ...a, creditoUsado: false } : a));
        else if (repo.tipo === 'reposicao_credito' && repo.creditoId) caCred = arr(caCred).map((c) => (c.id === repo.creditoId ? { ...c, usado: false } : c));
        else if (repo.faltaId) caFaltas = caFaltas.map((f) => (f.id === repo.faltaId ? { ...f, status: 'pendente', reposicaoId: undefined } : f));
      });
      let caVagas = state.vagas.filter((v) => !(v.turmaId === action.turmaId && v.data === caData));
      const caAulas = [...arr(state.aulasCanceladas), { id: cancelamentoId, turmaId: action.turmaId, data: caData, ts: new Date().toISOString(), professor: autor || null }];
      caVagas = stripVagasCanceladas(computeVagasExtras(state.turmas, caFaltas, caRepos, caVagas, todayStr(), caAus, config), caAulas);
      next = { ...state, faltas: caFaltas, reposicoes: caRepos, ausencias: caAus, creditos: caCred, vagas: caVagas, aulasCanceladas: caAulas };
      const extra = reposAfetadas.length ? `, ${reposAfetadas.length} reposição(ões) desfeita(s)` : '';
      next.log = addLog(state.log, autor, `Cancelou aula de ${getTurmaLabel(state.turmas, action.turmaId)} em ${fmtBRFull(caData)} — ${novasFaltas.length} ${novasFaltas.length === 1 ? 'aluno' : 'alunos'} marcado(s) como falta${extra}`, action.origem);
      break;
    }

    case 'REVERT_AULA_CANCELADA': {
      const entry = arr(state.aulasCanceladas).find((a) => a.id === action.id);
      if (!entry) return state;
      const removidasIds = new Set(state.faltas.filter((f) => f.cancelamentoId === action.id && f.status === 'pendente' && !f.reposicaoId).map((f) => f.id));
      const newFaltas = state.faltas.filter((f) => !removidasIds.has(f.id));
      const newAulas = arr(state.aulasCanceladas).filter((a) => a.id !== action.id);
      let newVagas = state.vagas.filter((v) => !(v.faltaId && removidasIds.has(v.faltaId)));
      newVagas = stripVagasCanceladas(computeVagasExtras(state.turmas, newFaltas, state.reposicoes, newVagas, todayStr(), state.ausencias, config), newAulas);
      next = { ...state, faltas: newFaltas, aulasCanceladas: newAulas, vagas: newVagas };
      next.log = addLog(state.log, autor, `Reativou aula de ${getTurmaLabel(state.turmas, entry.turmaId)} em ${fmtBRFull(entry.data)}`, action.origem);
      break;
    }

    case 'CLEANUP': {
      const td = todayStr();
      // Expira faltas pendentes cujo prazo de reposição já venceu (igual ao app
      // original): tira da lista ativa, fecha a vaga aberta delas, registra na
      // estatística e avisa no log. (Marcar reposição passada como realizada e
      // limpar falta marcada já acontece no normalizeState.)
      const expiradas = arr(state.faltas).filter((f) => faltaExpirada(f, config, td));
      const expIds = new Set(expiradas.map((f) => f.id));
      const faltas = expiradas.length ? state.faltas.filter((f) => !expIds.has(f.id)) : state.faltas;
      const vagasBase = expiradas.length ? state.vagas.filter((v) => !(v.faltaId && expIds.has(v.faltaId))) : state.vagas;
      // Recalcula vagas extras sobre a lista já sem as faltas expiradas.
      const vagas = stripVagasCanceladas(computeVagasExtras(state.turmas, faltas, state.reposicoes, vagasBase, td, state.ausencias, config), state.aulasCanceladas);
      const igual = !expiradas.length && vagas.length === state.vagas.length && vagas.every((v, i) => v.id === state.vagas[i].id);
      if (igual) return state; // nada mudou → não grava (evita churn no load)
      next = { ...state, faltas, vagas };
      if (expiradas.length) {
        next.estatisticas = {
          ...state.estatisticas,
          faltasExpiradas: [
            ...arr(state.estatisticas && state.estatisticas.faltasExpiradas),
            ...expiradas.map((f) => ({ alunoNome: f.alunoNome, turmaId: f.turmaId, data: arr(f.datas)[0], expiradaEm: getFaltaExpiry(f, config) })),
          ],
        };
        let log = state.log;
        expiradas.forEach((f) => {
          log = addLog(log, 'Sistema', `⏰ Expirou: falta pendente de ${f.alunoNome} (${getTurmaLabel(state.turmas, f.turmaId)}) — ${fmtBR(arr(f.datas)[0])}`, 'sistema');
        });
        next.log = log;
      }
      break;
    }

    // ---- Notas da turma ----
    case 'ADD_NOTA': {
      const texto = String(action.texto || '').trim();
      if (!texto) return state;
      const nota = { id: genId('nota'), turmaId: action.turmaId, texto, autor: autor || null, ts: new Date().toISOString() };
      next = { ...state, notas: [...arr(state.notas), nota] };
      break;
    }

    case 'DELETE_NOTA': {
      next = { ...state, notas: arr(state.notas).filter((n) => n.id !== action.id) };
      break;
    }

    // ---- Acesso do aluno (link ?c=CÓDIGO) ----
    case 'GERAR_ACESSO': {
      const { alunoNome, turmaId } = action;
      if (arr(state.acessos).some((a) => a.alunoNome === alunoNome && a.turmaId === turmaId)) return state;
      // Código único: colisão daria o mesmo link a dois alunos.
      const usados = new Set(arr(state.acessos).map((a) => a.codigo));
      let codigo;
      do { codigo = String(Math.floor(100000 + Math.random() * 900000)); } while (usados.has(codigo));
      next = { ...state, acessos: [...arr(state.acessos), { id: genId('ac'), codigo, alunoNome, turmaId }] };
      break;
    }

    case 'REVOGAR_ACESSO': {
      next = { ...state, acessos: arr(state.acessos).filter((a) => a.id !== action.id) };
      break;
    }

    // Turmas que o aluno quer ser avisado quando abrir vaga. Fica no acesso
    // dele, e não no navegador, para valer em qualquer aparelho.
    case 'SET_ALUNO_WATCHLIST': {
      const idsValidos = new Set(arr(state.turmas).map((t) => t.id));
      const lista = arr(action.watchlist).filter((id) => idsValidos.has(id));
      next = {
        ...state,
        acessos: arr(state.acessos).map((a) => (
          a.alunoNome === action.alunoNome && a.turmaId === action.turmaId ? { ...a, watchlist: lista } : a
        )),
      };
      break;
    }

    // ---- Painel ----
    case 'MARK_PAGO': {
      const repoMp = arr(state.reposicoes).find((r) => r.id === action.id);
      if (!repoMp) return state;
      next = { ...state, reposicoes: state.reposicoes.map((r) => (r.id === action.id ? { ...r, pago: !r.pago } : r)) };
      next.log = addLog(state.log, autor, `Marcou aula extra de ${repoMp.alunoNome} (${getTurmaLabel(state.turmas, repoMp.turmaOrigemId)}) como ${!repoMp.pago ? 'paga' : 'não paga'}`, action.origem);
      break;
    }

    case 'CANCEL_VAGAS_SLOT': {
      next = { ...state, vagas: state.vagas.map((v) => (v.turmaId === action.turmaId && v.data === action.data ? { ...v, cancelada: action.cancelada } : v)) };
      break;
    }

    case 'DELETE_LOG_ENTRY':
      next = { ...state, log: arr(state.log).filter((e) => e.id !== action.id) };
      break;

    case 'SAVE_SNAPSHOT': {
      const snap = { id: genId('snap'), ts: new Date().toISOString(), label: action.label || fmtBRFull(todayStr()), dados: action.dados || null };
      next = { ...state, snapshots: [snap, ...arr(state.snapshots)].slice(0, MAX_SNAPSHOTS) };
      break;
    }

    case 'DELETE_SNAPSHOT': {
      next = { ...state, snapshots: arr(state.snapshots).filter((s) => s.id !== action.id) };
      break;
    }

    case 'FREEZE_RESUMOS': {
      // Congela o resumo dos dias já passados (vira imutável) e poda os antigos.
      const fzTd = todayStr();
      const existentes = (state.resumosDiarios && typeof state.resumosDiarios === 'object') ? state.resumosDiarios : {};
      const novos = { ...existentes };
      let mudou = false;
      const ini = parseDate(fzTd); ini.setDate(ini.getDate() - RESUMO_JANELA_DIAS);
      const fim = parseDate(fzTd);
      // Nunca congelar dias anteriores ao primeiro uso da escola: o resumo sai
      // da lista de alunos de hoje, então antes disso seria histórico inventado.
      const primeiroUso = arr(state.log).map((e) => String(e.ts || '').slice(0, 10)).filter(Boolean).sort()[0] || fzTd;
      for (const d = new Date(ini); d < fim; d.setDate(d.getDate() + 1)) {
        const ds = dateToStr(d);
        if (ds < primeiroUso) continue;
        if (novos[ds]) continue;
        const turmasDia = computeResumoDia(state, ds, config);
        if (turmasDia.length) { novos[ds] = { data: ds, geradoEm: new Date().toISOString(), turmas: turmasDia }; mudou = true; }
      }
      const corte = parseDate(fzTd); corte.setDate(corte.getDate() - RESUMO_RETENCAO_DIAS);
      const corteStr = dateToStr(corte);
      Object.keys(novos).forEach((k) => { if (k < corteStr) { delete novos[k]; mudou = true; } });
      if (!mudou) return state;
      next = { ...state, resumosDiarios: novos };
      break;
    }

    default:
      return state;
  }
  return next;
}
