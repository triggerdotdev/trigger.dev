export function orgParamWhere(orgParam: string) {
  return { OR: [{ slug: orgParam }, { id: orgParam }] };
}
