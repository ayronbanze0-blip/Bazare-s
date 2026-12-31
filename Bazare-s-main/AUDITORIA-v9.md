# Sokofy — registo de auditoria (v9 backend / v151 frontend)

## Corrigido (validado por testes e verificação estática; falta testar com base de dados real)
| ID | P | Problema | Solução |
|---|---|---|---|
| ID-01 | P0 | Eliminar conta apagava saldo, encomendas com dinheiro retido e bilhetes por cumprir | Bloqueio com lista do que falta resolver (utilizador e admin) |
| ID-02 | P1 | Conta eliminada deixava eventos, cursos, vagas e anúncios no ar | Cancelados/retirados na eliminação |
| CS-01 | P0 | Conta suspensa continuava a vender bilhetes, cursos, serviços, vagas e anúncios | Escondidos e recusados enquanto suspensa |
| LE-01 | P1 | Soko Learn sem reembolso | Criador/admin reembolsa; comissão devolvida |
| SV-01 | P1 | Prestador não podia cancelar um serviço confirmado | Acção «Não posso fazer» |
| SV-02 | P2 | Podia confirmar-se uma reserva com hora passada | Recusado |
| AD-01 | P1 | Campanha paga por analisar não podia ser cancelada | Cancelar com reembolso total |
| NT-01 | P2 | Eventos, Learn e Ads não avisavam | Notificações nos momentos principais |

## Aberto (precisa de decisão tua)
| ID | P | Problema |
|---|---|---|
| ID-03 | P1 | Eliminar conta ainda apaga o histórico de encomendas concluídas da OUTRA parte. Proposta: anonimizar em vez de apagar. |
| EV-01 | P1 | O repasse dos bilhetes é manual (admin). Automático X dias após o evento? |
| EV-02 | P2 | Organizador não pode editar/adiar um evento. |
| LE-02 | P2 | Curso pago vai logo para o criador; se não tiver saldo, o reembolso falha. Reter até à data da aula? |
| FI-01 | P1 | Dinheiro Float em vez de Decimal; reconciliação com BD real. |

## Não auditado a fundo
Navegação, sistema social, comunicação, descoberta, retenção e administração.

## Rede social (backend v10 / frontend v152)
| ID | P | Problema | Solução |
|---|---|---|---|
| SO-01 | P1 | Bloquear mantinha a amizade | Amizade e pedidos apagados ao bloquear |
| SO-02 | P1 | Reels e histórias mostravam contas bloqueadas e suspensas | Filtrados |
| SO-03 | P0 | Eliminar o dono apagava a comunidade com publicações de todos | Bloqueio + passar a dono |
| SO-04 | P1 | Admin não via nem removia o conteúdo denunciado | Excerto + «Remover conteúdo» com registo |
| SO-05 | P2 | Quem denunciava não recebia resposta | Notificação |

Aberto na parte social: recurso de remoção fora do suporte; o media removido continua acessível pelo URL;
comentários, partilhas, hashtags, sondagens e chat ainda sem revisão de casos-limite.

## Rede social, 2.ª volta (backend v11)
| ID | P | Problema | Solução |
|---|---|---|---|
| SO-06 | P1 | Resposta a comentário no feed: id dentro do select do Prisma (provável erro 500) e sem validar a publicação | Corrigido (confirmar com BD real) |
| SO-07 | P2 | Gostos, reactores, sondagens e publicação de grupo ignoravam bloqueios | Aplicado |
| SO-08 | P2 | Guardados mostravam contas bloqueadas/suspensas e produtos retirados | Filtrados |
| SO-09 | P2 | Voto duplo em sondagem dava erro ou dois votos | Transacção |
| SO-10 | P2 | Mensagens para conta suspensa eram aceites | Recusadas |

Decisões abertas: comunidades com aprovação têm as publicações legíveis (e comentáveis) por não-membros;
membro removido pode voltar a entrar logo (banir precisa de tabela nova).

## Soko Works (backend v12 / frontend v153)
| ID | P | Problema | Solução |
|---|---|---|---|
| WK-01 | P1 | Jobs não avisava ninguém | Candidatura, mudança de estado e entrevista notificam |
| WK-02 | P1 | Vaga não podia ser renovada nem fechada como preenchida | «Renovar» (últimos 7 dias ou expirada) e «Vaga preenchida» |
| WK-03 | P2 | Pro, selo, vagas e anúncios terminavam sem aviso | Lembrete 2 a 3 dias antes |
| WK-04 | P2 | Verificação recusada sem motivo nem registo | Motivo opcional e auditoria |
| WK-05 | P2 | Duas promoções em simultâneo podiam gastar a mesma grátis | Bloqueio por conta |

Decisões abertas: a taxa de verificação (1500 MT) não é devolvida na recusa; editar/adiar eventos
(implica direito a reembolso); CPC/CPM nos anúncios.

## Taxa de verificação (backend v13 / frontend v154)
Na recusa devolve-se 50% do valor pago (variável VERIFICATION_REFUND_PCT, 0 a 100). Vale também para
pedidos já em análise. O preço é mostrado com a devolução antes de pagar.

## Verificação de conta (backend v14 / frontend v155) — substitui a regra da v13
Sem recusa nem devolução: o selo é atribuído 10 minutos depois do pagamento (VERIFICATION_MINUTES).
Pedidos já pendentes são atribuídos no arranque. Retirar um selo: painel de utilizadores.
Risco em aberto: ninguém confirma a identidade antes do selo. Proposta: exigir documento antes de pagar.
