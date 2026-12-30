type AccountOption = { id: string; account_kind: 'new_api' | 'sub2api' | 'custom' };

export function assignmentAccountKind(accounts: AccountOption[], accountId?: string) {
	return accounts.find(account => account.id === accountId)?.account_kind ?? 'custom';
}

export function toggleKeyReplacement<T extends { replaceSecret: boolean; secret: string }>(draft: T) {
	return { ...draft, replaceSecret: !draft.replaceSecret, secret: '' };
}
