-- ============================================================
-- ACHE OBRA / JISA
-- Controle mensal de imagens para planos normais e manuais
--
-- Execute este SQL no Supabase antes de publicar o server_ia.js.
-- A franquia usa tab_planos.limite_imagens_ia e
-- tab_planos_manuais.limite_imagens_ia.
-- O período é o mês UTC, registrado em tab_jisa_imagens_uso.periodo.
-- ============================================================

CREATE OR REPLACE FUNCTION public.reservar_imagem_ia(p_usuario_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
    v_id_plano_atual uuid;
    v_plano_id uuid;
    v_nome_plano_ativo text;
    v_nome_plano text;
    v_limite integer := 0;
    v_utilizado integer := 0;
    v_periodo date;
    v_plano_manual_encontrado boolean := false;
    v_usuario_encontrado boolean := false;
BEGIN
    -- A chamada deve vir de uma sessão autenticada e só pode operar
    -- sobre o próprio usuário. O backend envia o JWT original do Flutter.
    IF auth.uid() IS NULL OR auth.uid() <> p_usuario_id THEN
        RAISE EXCEPTION 'USUARIO_NAO_AUTORIZADO'
            USING ERRCODE = '42501';
    END IF;

    v_periodo := date_trunc('month', now() AT TIME ZONE 'UTC')::date;

    -- Serializa as reservas do mesmo usuário e lê os vínculos atuais.
    SELECT
        u.id_plano_atual,
        u.plano_id,
        u.nome_plano_ativo
    INTO
        v_id_plano_atual,
        v_plano_id,
        v_nome_plano_ativo
    FROM public.tab_usuarios u
    WHERE u.id = p_usuario_id
    FOR UPDATE;

    v_usuario_encontrado := FOUND;

    IF NOT v_usuario_encontrado THEN
        RETURN jsonb_build_object(
            'permitido', false,
            'limite', 0,
            'utilizado', 0,
            'restante', 0,
            'nome_plano', 'Plano não identificado',
            'periodo', to_char(v_periodo, 'YYYY-MM')
        );
    END IF;

    -- Primeiro verifica o ID de plano atual diretamente na tabela manual.
    -- Não depende do nome do plano (teste, cortesia, parceria etc.).
    IF v_id_plano_atual IS NOT NULL THEN
        SELECT
            pm.nome_plano,
            greatest(coalesce(pm.limite_imagens_ia, 0), 0)
        INTO
            v_nome_plano,
            v_limite
        FROM public.tab_planos_manuais pm
        WHERE pm.id = v_id_plano_atual
          AND (pm.usuario_id IS NULL OR pm.usuario_id = p_usuario_id)
          AND coalesce(pm.ativo, false) = true
          AND lower(coalesce(pm.status, 'ativo')) = 'ativo'
          AND (pm.data_inicio IS NULL OR pm.data_inicio <= now())
          AND (pm.data_fim IS NULL OR pm.data_fim >= now())
        LIMIT 1;

        v_plano_manual_encontrado := FOUND;

        -- Se o ID atual pertence a um plano manual, mas ele está inativo,
        -- expirado ou vinculado a outro usuário, não faça fallback para plano normal.
        IF NOT v_plano_manual_encontrado
           AND EXISTS (
               SELECT 1
               FROM public.tab_planos_manuais pm
               WHERE pm.id = v_id_plano_atual
           ) THEN
            RETURN jsonb_build_object(
                'permitido', false,
                'limite', 0,
                'utilizado', 0,
                'restante', 0,
                'nome_plano', coalesce(v_nome_plano_ativo, 'Plano manual inativo ou expirado'),
                'periodo', to_char(v_periodo, 'YYYY-MM')
            );
        END IF;
    END IF;

    -- Compatibilidade: alguns cadastros antigos podem guardar o ID manual
    -- em plano_id em vez de id_plano_atual.
    IF NOT v_plano_manual_encontrado AND v_plano_id IS NOT NULL THEN
        SELECT
            pm.nome_plano,
            greatest(coalesce(pm.limite_imagens_ia, 0), 0)
        INTO
            v_nome_plano,
            v_limite
        FROM public.tab_planos_manuais pm
        WHERE pm.id = v_plano_id
          AND (pm.usuario_id IS NULL OR pm.usuario_id = p_usuario_id)
          AND coalesce(pm.ativo, false) = true
          AND lower(coalesce(pm.status, 'ativo')) = 'ativo'
          AND (pm.data_inicio IS NULL OR pm.data_inicio <= now())
          AND (pm.data_fim IS NULL OR pm.data_fim >= now())
        LIMIT 1;

        v_plano_manual_encontrado := FOUND;

        IF NOT v_plano_manual_encontrado
           AND EXISTS (
               SELECT 1
               FROM public.tab_planos_manuais pm
               WHERE pm.id = v_plano_id
           ) THEN
            RETURN jsonb_build_object(
                'permitido', false,
                'limite', 0,
                'utilizado', 0,
                'restante', 0,
                'nome_plano', coalesce(v_nome_plano_ativo, 'Plano manual inativo ou expirado'),
                'periodo', to_char(v_periodo, 'YYYY-MM')
            );
        END IF;
    END IF;

    -- Se não for um plano manual válido, procura o plano normal.
    IF NOT v_plano_manual_encontrado THEN
        SELECT
            p.nome_plano,
            greatest(coalesce(p.limite_imagens_ia, 0), 0)
        INTO
            v_nome_plano,
            v_limite
        FROM public.tab_planos p
        WHERE p.id = coalesce(v_plano_id, v_id_plano_atual)
          AND lower(coalesce(p.status, 'ativo')) = 'ativo'
        LIMIT 1;

        IF NOT FOUND AND v_id_plano_atual IS NOT NULL
                     AND v_plano_id IS NOT NULL
                     AND v_id_plano_atual <> v_plano_id THEN
            SELECT
                p.nome_plano,
                greatest(coalesce(p.limite_imagens_ia, 0), 0)
            INTO
                v_nome_plano,
                v_limite
            FROM public.tab_planos p
            WHERE p.id = v_id_plano_atual
              AND lower(coalesce(p.status, 'ativo')) = 'ativo'
            LIMIT 1;
        END IF;
    END IF;

    -- Plano ausente, inativo ou manual expirado: negar por segurança.
    IF v_nome_plano IS NULL THEN
        RETURN jsonb_build_object(
            'permitido', false,
            'limite', 0,
            'utilizado', 0,
            'restante', 0,
            'nome_plano', coalesce(v_nome_plano_ativo, 'Plano não identificado'),
            'periodo', to_char(v_periodo, 'YYYY-MM')
        );
    END IF;

    -- Cria o contador mensal, se ainda não existir.
    INSERT INTO public.tab_jisa_imagens_uso (
        usuario_id,
        periodo,
        quantidade
    )
    VALUES (
        p_usuario_id,
        v_periodo,
        0
    )
    ON CONFLICT (usuario_id, periodo) DO NOTHING;

    -- Bloqueia a linha do contador. A linha do usuário também está bloqueada,
    -- evitando reservas concorrentes para a mesma conta.
    SELECT u.quantidade
    INTO v_utilizado
    FROM public.tab_jisa_imagens_uso u
    WHERE u.usuario_id = p_usuario_id
      AND u.periodo = v_periodo
    FOR UPDATE;

    v_utilizado := coalesce(v_utilizado, 0);
    v_limite := greatest(coalesce(v_limite, 0), 0);

    IF v_utilizado >= v_limite THEN
        RETURN jsonb_build_object(
            'permitido', false,
            'limite', v_limite,
            'utilizado', v_utilizado,
            'restante', greatest(v_limite - v_utilizado, 0),
            'nome_plano', coalesce(v_nome_plano, 'Plano'),
            'periodo', to_char(v_periodo, 'YYYY-MM')
        );
    END IF;

    UPDATE public.tab_jisa_imagens_uso
    SET
        quantidade = quantidade + 1,
        atualizado_em = now()
    WHERE usuario_id = p_usuario_id
      AND periodo = v_periodo
    RETURNING quantidade INTO v_utilizado;

    RETURN jsonb_build_object(
        'permitido', true,
        'limite', v_limite,
        'utilizado', v_utilizado,
        'restante', greatest(v_limite - v_utilizado, 0),
        'nome_plano', coalesce(v_nome_plano, 'Plano'),
        'periodo', to_char(v_periodo, 'YYYY-MM')
    );
END;
$function$;


CREATE OR REPLACE FUNCTION public.estornar_imagem_ia(p_usuario_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
    v_id_plano_atual uuid;
    v_plano_id uuid;
    v_nome_plano_ativo text;
    v_nome_plano text;
    v_limite integer := 0;
    v_utilizado integer := 0;
    v_periodo date;
    v_plano_manual_encontrado boolean := false;
BEGIN
    IF auth.uid() IS NULL OR auth.uid() <> p_usuario_id THEN
        RAISE EXCEPTION 'USUARIO_NAO_AUTORIZADO'
            USING ERRCODE = '42501';
    END IF;

    v_periodo := date_trunc('month', now() AT TIME ZONE 'UTC')::date;

    SELECT
        u.id_plano_atual,
        u.plano_id,
        u.nome_plano_ativo
    INTO
        v_id_plano_atual,
        v_plano_id,
        v_nome_plano_ativo
    FROM public.tab_usuarios u
    WHERE u.id = p_usuario_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'permitido', false,
            'limite', 0,
            'utilizado', 0,
            'restante', 0,
            'nome_plano', 'Plano não identificado',
            'periodo', to_char(v_periodo, 'YYYY-MM')
        );
    END IF;

    IF v_id_plano_atual IS NOT NULL THEN
        SELECT
            pm.nome_plano,
            greatest(coalesce(pm.limite_imagens_ia, 0), 0)
        INTO
            v_nome_plano,
            v_limite
        FROM public.tab_planos_manuais pm
        WHERE pm.id = v_id_plano_atual
          AND (pm.usuario_id IS NULL OR pm.usuario_id = p_usuario_id)
        LIMIT 1;

        v_plano_manual_encontrado := FOUND;
    END IF;

    IF NOT v_plano_manual_encontrado AND v_plano_id IS NOT NULL THEN
        SELECT
            pm.nome_plano,
            greatest(coalesce(pm.limite_imagens_ia, 0), 0)
        INTO
            v_nome_plano,
            v_limite
        FROM public.tab_planos_manuais pm
        WHERE pm.id = v_plano_id
          AND (pm.usuario_id IS NULL OR pm.usuario_id = p_usuario_id)
        LIMIT 1;

        v_plano_manual_encontrado := FOUND;
    END IF;

    IF NOT v_plano_manual_encontrado THEN
        SELECT
            p.nome_plano,
            greatest(coalesce(p.limite_imagens_ia, 0), 0)
        INTO
            v_nome_plano,
            v_limite
        FROM public.tab_planos p
        WHERE p.id = coalesce(v_plano_id, v_id_plano_atual)
        LIMIT 1;

        IF NOT FOUND AND v_id_plano_atual IS NOT NULL
                     AND v_plano_id IS NOT NULL
                     AND v_id_plano_atual <> v_plano_id THEN
            SELECT
                p.nome_plano,
                greatest(coalesce(p.limite_imagens_ia, 0), 0)
            INTO
                v_nome_plano,
                v_limite
            FROM public.tab_planos p
            WHERE p.id = v_id_plano_atual
            LIMIT 1;
        END IF;
    END IF;

    -- Estorna no contador do mês corrente. Nunca permite quantidade negativa.
    UPDATE public.tab_jisa_imagens_uso
    SET
        quantidade = greatest(quantidade - 1, 0),
        atualizado_em = now()
    WHERE usuario_id = p_usuario_id
      AND periodo = v_periodo
    RETURNING quantidade INTO v_utilizado;

    v_utilizado := coalesce(v_utilizado, 0);
    v_limite := greatest(coalesce(v_limite, 0), 0);

    RETURN jsonb_build_object(
        'permitido', v_utilizado < v_limite,
        'limite', v_limite,
        'utilizado', v_utilizado,
        'restante', greatest(v_limite - v_utilizado, 0),
        'nome_plano', coalesce(v_nome_plano, v_nome_plano_ativo, 'Plano'),
        'periodo', to_char(v_periodo, 'YYYY-MM')
    );
END;
$function$;


-- As funções só podem ser chamadas por usuários autenticados.
-- SECURITY DEFINER permite atualizar as tabelas mesmo com RLS, mas a
-- validação auth.uid() impede que um usuário opere sobre outra conta.
REVOKE ALL ON FUNCTION public.reservar_imagem_ia(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reservar_imagem_ia(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.reservar_imagem_ia(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.estornar_imagem_ia(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.estornar_imagem_ia(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.estornar_imagem_ia(uuid) TO authenticated;
